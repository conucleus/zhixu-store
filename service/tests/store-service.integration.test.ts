// Postgres integration tests for @zhixu-store/service: exercises real
// PostgresZhixuRegistryStore (#private fields, isolated schemas cleaned up via
// DROP SCHEMA CASCADE), HTTP server (startStoreApiServer), narrow
// ChainReadClient queries, visibility policies (public read & permissionless
// mirror write), EIP-1271/delegate gates, narrowed disclosure receipts, and
// batch Merkle anchorer persistence including anchorer.

import { randomBytes } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type {
  ChainComplianceRevocation,
  ChainDisclosureCommitment,
  ChainOnChainPlan,
  ChainOnChainSupplier,
  ChainOrderProjection,
  ChainProvenance,
  ChainReadMeta,
} from "@uvp-eth/chain-read-contract";
import { onchainSignalId, onchainStageId } from "@uvp-eth/protocol-bindings";
import { ConfigError, noopLogger, type Address, type Hex } from "@uvp-eth/service-runtime";
import {
  ChainReadError,
  type ChainComplianceCommitmentsQuery,
  type ChainComplianceRevocationsQuery,
  type ChainOnChainPlansQuery,
  type ChainOnChainSuppliersQuery,
  type ChainReadClient,
  type ChainReadFreshnessOptions,
} from "@uvp-eth/uvp-client/chain-read";
import {
  UVP_DISCLOSURE_REQUEST_HEADER,
  ZHIXU_ADMIN_TOKEN_HEADER,
  ZHIXU_DESCRIPTOR_SCHEMA_VERSION,
  buildDisclosureRequestTypedData,
  buildSupplierKybAttestationRecordTypedData,
  buildSupplierProfileRecordTypedData,
  buildVisibilityPolicyRecordTypedData,
  buildZhixuAttestationRecordTypedData,
  buildZhixuRecordTypedData,
  computeCanonicalPayloadHash,
  computeDisclosureCommitment,
  computeDisclosureReceiptLeaf,
  computeKybAttestationUid,
  computeZhixuAttestationUid,
  computeZhixuDescriptorHash,
  decodeStoreAdminSupplierKybAttestationRecordResponse,
  decodeStoreAdminSupplierProfileRecordResponse,
  decodeStoreAdminVisibilityPolicyRecordResponse,
  decodeStoreAdminZhixuAttestationRecordResponse,
  decodeStoreAdminZhixuRecordResponse,
  decodeStoreDisclosureReceiptsResponse,
  decodeStorePlanResponse,
  decodeStorePlansResponse,
  decodeStoreSupplierResponse,
  decodeStoreSuppliersResponse,
  decodeStoreVisibilityPolicyResponse,
  encodeDisclosureRequestHeader,
  verifyDisclosureMerkleProof,
  type DisclosureScope,
  type ZhixuDescriptorDocument,
} from "@zhixu-store/contract";
import {
  PostgresZhixuRegistryStore,
  REGISTRY_DEFAULT_MAX_VISIBILITY_POLICY_VERSIONS,
  runRegistryMigrations,
  type Eip1271SignatureVerifier,
  type VisibilityPolicyRule,
} from "@zhixu-store/registry";
import {
  createStoreApiRouter,
  hashAdminToken,
  runAnchorKeeperCli,
  runDisclosureAnchorBatch,
  startStoreApiServer,
} from "../src/index.js";

const testDatabaseUrl = process.env.ZHIXU_REGISTRY_POSTGRES_TEST_URL;
if (!testDatabaseUrl) {
  throw new Error(
    "ZHIXU_REGISTRY_POSTGRES_TEST_URL is required to run zhixu-store-service integration tests",
  );
}

const CHAIN_ID = 31337;
const FIXED_NOW_SEC = 1_760_000_000;
const FIXED_NOW = () => new Date(FIXED_NOW_SEC * 1_000);
const REGISTRY_ADDR = "0x0000000000000000000000000000000000000101" as Address;
const SM_ADDR = "0x0000000000000000000000000000000000000103" as Address;
const ANCHOR_ADDR = "0x0000000000000000000000000000000000000105" as Address;
const STRANGER_ADDR = "0x0000000000000000000000000000000000000909" as Address;

const b32 = (hex: string): Hex => `0x${hex.padStart(64, "0")}`;
const SID_VIEWER = b32("11");
const SID_TARGET = b32("22");
const SID_PUBLIC = b32("23");
const SID_KYB_ONLY = b32("24");
const SID_ANONYMOUS = b32("25");
const SID_PREV = b32("26");
const PLAN_A = b32("31");
const PLAN_B = b32("32");
const PLAN_COMMITTED_ONLY = b32("33");
const PLAN_UNWATCHED = b32("39");
const PLAN_HASH_A = b32("41");
const PLAN_HASH_B = b32("42");
const PLAN_HASH_C = b32("43");
const ORDER_ROOT = b32("51");
const STAGE_VIEWER = onchainStageId("buyer_auditor");
const STAGE_PRIVATE = onchainStageId("bonded_carrier");
const STAGE_PUBLIC = onchainStageId("customs_broker");
const STAGE_KYB_ONLY = onchainStageId("warehouse_inspector");
const STAGE_TARGET = b32("62");
const SOURCE_ID = b32("71");
const SIGNAL_ID = onchainSignalId("bonded_carrier.cargo_cleared");
const DESC_HASH_V1 = b32("91");
const DESC_HASH_V2 = b32("92");

const publisherAcct = privateKeyToAccount(generatePrivateKey());
const registrarAcctA = privateKeyToAccount(generatePrivateKey());
const registrarAcctB = privateKeyToAccount(generatePrivateKey());
const viewerAcct = privateKeyToAccount(generatePrivateKey());
const privateSupplierAcct = privateKeyToAccount(generatePrivateKey());
const publicSupplierAcct = privateKeyToAccount(generatePrivateKey());
const kybOnlySupplierAcct = privateKeyToAccount(generatePrivateKey());
const anonymousSupplierAcct = privateKeyToAccount(generatePrivateKey());
const anchorerAcct = privateKeyToAccount(generatePrivateKey());

const descriptorDoc: ZhixuDescriptorDocument = {
  schemaVersion: ZHIXU_DESCRIPTOR_SCHEMA_VERSION,
  displayName: { default: "Cold-Chain Customs Order" },
  summary: { default: "Cross-border cold-chain inspection workflow" },
  stages: {
    [STAGE_VIEWER]: { stageIdentifier: "buyer_auditor", label: { default: "Buyer Auditor" } },
    [STAGE_PRIVATE]: { stageIdentifier: "bonded_carrier", label: { default: "Bonded Carrier" } },
  },
  signals: {
    [SIGNAL_ID]: {
      stageIdentifier: "bonded_carrier",
      signalName: "cargo_cleared",
      label: { default: "Cargo Cleared" },
    },
  },
};
const descriptorRaw = JSON.stringify(descriptorDoc);
const descriptorHash = computeZhixuDescriptorHash(descriptorRaw);

const SCOPED_META: ChainReadMeta = {
  scannedThroughBlock: "42",
  syncStatus: "current",
  scope: "scoped",
  watchedPlanIds: [PLAN_A],
  servedBy: "local",
};

const FULL_META: ChainReadMeta = {
  scannedThroughBlock: "20",
  syncStatus: "current",
  scope: "full",
  servedBy: "local",
};

function prov(
  blockNumber: string,
  contractAddress: Address = SM_ADDR,
  logIndex = 0,
): ChainProvenance {
  return {
    chainId: CHAIN_ID,
    contractAddress,
    blockNumber,
    transactionIndex: 0,
    transactionHash: b32((2000 + Number(blockNumber) + logIndex).toString(16)),
    logIndex,
  };
}

function eventProof(
  eventName: string,
  blockNumber: string,
  contractAddress: Address = SM_ADDR,
  logIndex = 0,
) {
  return {
    ...prov(blockNumber, contractAddress, logIndex),
    eventId: `${eventName}-${blockNumber}-${logIndex}`,
    eventName,
    args: {},
  };
}

function makeOnChainSupplier(
  sid: Hex,
  account: Address,
  status: ChainOnChainSupplier["onChainStatus"] = "active",
  blockNumber = "3",
): ChainOnChainSupplier {
  const p = prov(blockNumber, REGISTRY_ADDR);
  return {
    chainId: CHAIN_ID,
    registryAddress: REGISTRY_ADDR,
    sid,
    account: account.toLowerCase() as Address,
    onChainStatus: status,
    registeredAt: p,
    updatedAt: p,
  };
}

function makeOnChainPlan(params: {
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly publisher: Address;
  readonly finalized?: boolean;
  readonly defaultBindings?: readonly { readonly stageId: Hex; readonly supplierId: Hex }[];
}): ChainOnChainPlan {
  const p = prov("5");
  const finalized = params.finalized ?? true;
  return {
    chainId: CHAIN_ID,
    planId: params.planId,
    stateMachineAddress: SM_ADDR,
    planHash: params.planHash,
    hookCount: "1",
    publisher: params.publisher.toLowerCase() as Address,
    committedAt: p,
    ...(finalized ? { finalizedAt: p } : {}),
    selectorBindings: [],
    signalCapabilities: [],
    supplierBindings: (params.defaultBindings ?? []).map((b) => ({
      stageId: b.stageId,
      supplierId: b.supplierId,
      kind: "default" as const,
    })),
    registeredAt: p,
    updatedAt: p,
    proof: eventProof(finalized ? "PlanFinalized" : "PlanCommitted", "5"),
  };
}

function makeOrder(params: {
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly orderId: Hex;
  readonly blockNumber?: string;
  readonly assignments?: readonly {
    readonly stageId: Hex;
    readonly supplierId: Hex;
    readonly supplierAccount?: Address;
    readonly previousSupplierId?: Hex;
    readonly blockNumber?: string;
  }[];
  readonly submitter?: Address;
  readonly signalStageId?: Hex;
  readonly signalBlock?: string;
}): ChainOrderProjection {
  const block = params.blockNumber ?? "6";
  const regProv = prov(block);
  const stageSupplierAssignments: Record<
    string,
    ChainOrderProjection["stageSupplierAssignments"][string]
  > = {};
  for (const [idx, a] of (params.assignments ?? []).entries()) {
    const aBlock = a.blockNumber ?? "7";
    stageSupplierAssignments[a.stageId.toLowerCase()] = {
      orderId: params.orderId,
      targetStageId: a.stageId,
      supplierId: a.supplierId,
      ...(a.previousSupplierId ? { previousSupplierId: a.previousSupplierId } : {}),
      patchNonce: "1",
      ...(a.supplierAccount ? { supplierAccount: a.supplierAccount.toLowerCase() as Address } : {}),
      updatedAt: prov(aBlock, SM_ADDR, idx),
      proof: eventProof("StageSupplierAssigned", aBlock, SM_ADDR, idx),
    };
  }
  const sigBlock = params.signalBlock ?? "8";
  const signals: Record<string, ChainOrderProjection["signals"][string]> = params.submitter
    ? {
        s1: {
          orderId: params.orderId,
          sourceId: SOURCE_ID,
          signalId: SIGNAL_ID,
          payloadHash: b32("aa"),
          idempotencyKey: b32("bb"),
          submitter: params.submitter.toLowerCase() as Address,
          factStageId: params.signalStageId ?? STAGE_TARGET,
          submittedAt: prov(sigBlock),
          proof: eventProof("SignalSubmitted", sigBlock),
        },
      }
    : {};
  return {
    orderId: params.orderId,
    chainId: CHAIN_ID,
    contractAddress: SM_ADDR,
    planId: params.planId,
    planHash: params.planHash,
    status: "registered",
    signals,
    stageMaterializations: {},
    stageSupplierAssignments,
    stageFiles: {},
    hooks: {},
    timeline: [],
    proof: [eventProof("OrderRegistered", block)],
    registeredAt: regProv,
    updatedAt: params.submitter ? prov(sigBlock) : regProv,
  };
}

interface ChainReadStub extends ChainReadClient {
  setSuppliers(next: readonly ChainOnChainSupplier[]): void;
  setRevocations(next: readonly ChainComplianceRevocation[]): void;
  setCommitments(next: readonly ChainDisclosureCommitment[]): void;
  readonly listSuppliersCalls: ChainOnChainSuppliersQuery[];
  readonly getPlanCalls: string[];
  readonly revocationCalls: ChainComplianceRevocationsQuery[];
  readonly commitmentCalls: ChainComplianceCommitmentsQuery[];
}

function makeChainReadStub(initial: {
  readonly suppliers?: readonly ChainOnChainSupplier[];
  readonly plans?: readonly ChainOnChainPlan[];
  readonly orders?: readonly ChainOrderProjection[];
  readonly revocations?: readonly ChainComplianceRevocation[];
  readonly commitments?: readonly ChainDisclosureCommitment[];
  readonly meta?: ChainReadMeta;
  readonly unwatchedPlanIds?: readonly Hex[];
  readonly maxScannedBlock?: bigint;
  readonly transportError?: boolean;
}): ChainReadStub {
  let suppliers = [...(initial.suppliers ?? [])];
  const plans = initial.plans ?? [];
  const orders = initial.orders ?? [];
  let revocations = [...(initial.revocations ?? [])];
  let commitments = [...(initial.commitments ?? [])];
  const meta = initial.meta ?? FULL_META;
  const unwatched = new Set((initial.unwatchedPlanIds ?? []).map((id) => id.toLowerCase()));
  const watchedPlanIds = plans.map((p) => p.planId);
  const listSuppliersCalls: ChainOnChainSuppliersQuery[] = [];
  const getPlanCalls: string[] = [];
  const revocationCalls: ChainComplianceRevocationsQuery[] = [];
  const commitmentCalls: ChainComplianceCommitmentsQuery[] = [];

  const guard = (minBlock?: string | number | bigint) => {
    if (initial.transportError) {
      throw new ChainReadError(
        "transport",
        "chain read transport failed: http://secret:pw@10.0.0.1/chain",
        { retryable: true },
      );
    }
    if (minBlock !== undefined && initial.maxScannedBlock !== undefined) {
      const required = BigInt(minBlock);
      if (required > initial.maxScannedBlock) {
        throw new ChainReadError("behind_min_block", "projection behind minBlock", {
          status: 503,
          serverErrorCode: "chain_projection_behind_min_block",
          retryable: true,
          scannedThroughBlock: initial.maxScannedBlock.toString(),
          requiredBlock: required.toString(),
        });
      }
    }
  };

  const guardPlan = (planId: string) => {
    if (unwatched.has(planId.toLowerCase())) {
      throw new ChainReadError("plan_not_watched", "plan is not watched", {
        status: 422,
        serverErrorCode: "plan_not_watched",
        retryable: false,
        planId: planId.toLowerCase(),
        watchedPlanIds,
      });
    }
  };

  const client = {
    listSuppliersCalls,
    getPlanCalls,
    revocationCalls,
    commitmentCalls,
    setSuppliers(next: readonly ChainOnChainSupplier[]) {
      suppliers = [...next];
    },
    setRevocations(next: readonly ChainComplianceRevocation[]) {
      revocations = [...next];
    },
    setCommitments(next: readonly ChainDisclosureCommitment[]) {
      commitments = [...next];
    },
    async listSuppliers(query?: ChainOnChainSuppliersQuery) {
      guard(query?.minBlock);
      listSuppliersCalls.push(query ?? {});
      const sidSet = query?.sids
        ? new Set(query.sids.map((sid) => sid.toLowerCase()))
        : undefined;
      const account = query?.account?.toLowerCase();
      return suppliers.filter((s) => {
        if (sidSet && !sidSet.has(s.sid.toLowerCase())) {
          return false;
        }
        if (account && s.account.toLowerCase() !== account) {
          return false;
        }
        if (query?.activeOnly === true && s.onChainStatus !== "active") {
          return false;
        }
        return true;
      });
    },
    async getSupplier(sid: string, options?: ChainReadFreshnessOptions) {
      guard(options?.minBlock);
      return suppliers.find((s) => s.sid.toLowerCase() === sid.toLowerCase());
    },
    async listPlans(query?: ChainOnChainPlansQuery) {
      guard(query?.minBlock);
      const requestedUnwatched = (query?.planIds ?? []).filter((id) =>
        unwatched.has(id.toLowerCase()),
      );
      if (requestedUnwatched.length > 0) {
        throw new ChainReadError("plan_not_watched", "plan is not watched", {
          status: 422,
          serverErrorCode: "plan_not_watched",
          retryable: false,
          unwatchedPlanIds: requestedUnwatched,
          watchedPlanIds,
        });
      }
      return plans.filter((p) => {
        if (
          query?.planIds &&
          !query.planIds.some((id) => id.toLowerCase() === p.planId.toLowerCase())
        ) {
          return false;
        }
        if (
          query?.publishers &&
          (!p.publisher ||
            !query.publishers.some((pub) => pub.toLowerCase() === p.publisher!.toLowerCase()))
        ) {
          return false;
        }
        return true;
      });
    },
    async getPlan(planId: string, options?: ChainReadFreshnessOptions) {
      guard(options?.minBlock);
      getPlanCalls.push(planId);
      guardPlan(planId);
      return plans.find((p) => p.planId.toLowerCase() === planId.toLowerCase());
    },
    async getOrderByPlan(
      planId: string,
      orderId: string,
      options?: ChainReadFreshnessOptions,
    ) {
      guard(options?.minBlock);
      guardPlan(planId);
      const order = orders.find(
        (o) =>
          o.planId.toLowerCase() === planId.toLowerCase() &&
          o.orderId.toLowerCase() === orderId.toLowerCase(),
      );
      if (!order) {
        throw new ChainReadError("not_found", "order not found", { status: 404, retryable: false });
      }
      return { order, meta };
    },
    async listComplianceRevocations(query: ChainComplianceRevocationsQuery) {
      guard(query.minBlock);
      revocationCalls.push(query);
      const revokerSet = query.revokers
        ? new Set(query.revokers.map((r) => r.toLowerCase()))
        : undefined;
      const uidSet = query.uids ? new Set(query.uids.map((u) => u.toLowerCase())) : undefined;
      const filtered = revocations.filter((r) => {
        if (revokerSet && !revokerSet.has(r.revoker.toLowerCase())) {
          return false;
        }
        if (uidSet && !uidSet.has(r.uid.toLowerCase())) {
          return false;
        }
        return true;
      });
      const limited = query.limit !== undefined ? filtered.slice(0, query.limit) : filtered;
      return { revocations: limited, meta };
    },
    async listComplianceCommitments(query: ChainComplianceCommitmentsQuery) {
      guard(query.minBlock);
      commitmentCalls.push(query);
      const committer = query.committer.toLowerCase();
      const hashSet = new Set(query.hashes.map((h) => h.toLowerCase()));
      const filtered = commitments.filter(
        (c) =>
          c.committer.toLowerCase() === committer &&
          hashSet.has(c.blindedReceiptHash.toLowerCase()),
      );
      return { commitments: filtered, meta };
    },
    async getSyncState() {
      guard();
      return {
        chainId: CHAIN_ID,
        contractAddress: SM_ADDR,
        syncStatus: "indexed" as const,
        confirmationDepth: 0,
        eventCount: 1,
        updatedAt: FIXED_NOW().toISOString(),
      };
    },
  };

  return client as unknown as ChainReadStub;
}

async function signDisclosureHeader(params: {
  readonly account: PrivateKeyAccount;
  readonly targetSid?: Hex;
  readonly planId?: Hex;
  readonly orderId?: Hex;
  readonly scope: DisclosureScope;
  readonly purpose?: string;
  readonly nonce: Hex;
}): Promise<string> {
  const request = {
    chainId: CHAIN_ID,
    viewer: params.account.address,
    ...(params.targetSid ? { targetSid: params.targetSid } : {}),
    ...(params.planId ? { planId: params.planId } : {}),
    ...(params.orderId ? { orderId: params.orderId } : {}),
    scope: params.scope,
    purpose: params.purpose ?? "compliance_audit",
    nonce: params.nonce,
    issuedAt: FIXED_NOW_SEC - 10,
    expiresAt: FIXED_NOW_SEC + 300,
  };
  const signature = await params.account.signTypedData(buildDisclosureRequestTypedData(request));
  return encodeDisclosureRequestHeader({ ...request, signature });
}

async function registerSignedZhixu(
  store: PostgresZhixuRegistryStore,
  params: {
    readonly account: PrivateKeyAccount;
    readonly planId: Hex;
    readonly planHash: Hex;
    readonly version: number;
    readonly displayName: string;
    readonly regions: readonly string[];
    readonly categories: readonly string[];
    readonly capabilities: readonly string[];
    readonly descriptorUri?: string;
    readonly descriptorHash: Hex;
  },
) {
  const { account, ...rest } = params;
  const fields = {
    chainId: CHAIN_ID,
    ...rest,
    registeredBy: account.address.toLowerCase() as Address,
  };
  return store.registerZhixuRecord({
    ...fields,
    signature: await account.signTypedData(buildZhixuRecordTypedData(fields)),
  });
}

async function registerSignedKyz(
  store: PostgresZhixuRegistryStore,
  params: {
    readonly attester: PrivateKeyAccount;
    readonly planId: Hex;
    readonly planHash: Hex;
    readonly descriptorHash: Hex;
    readonly attesterName: string;
    readonly level: string;
    readonly attestedAt: string;
    readonly expiresAt?: string;
    readonly proofHash: Hex;
    readonly proofUri?: string;
  },
) {
  const { attester, ...rest } = params;
  const fields = {
    chainId: CHAIN_ID,
    version: 1,
    status: "attested" as const,
    ...rest,
    attesterAccount: attester.address.toLowerCase() as Address,
  };
  return store.registerZhixuAttestation({
    ...fields,
    signature: await attester.signTypedData(buildZhixuAttestationRecordTypedData(fields)),
  });
}

async function registerSignedProfile(
  store: PostgresZhixuRegistryStore,
  params: {
    readonly account: PrivateKeyAccount;
    readonly sid: Hex;
    readonly visibility: "public" | "private";
    readonly displayName: string;
    readonly regions?: readonly string[];
    readonly categories?: readonly string[];
    readonly capabilities?: readonly string[];
  },
) {
  const fields = {
    chainId: CHAIN_ID,
    sid: params.sid,
    version: 1,
    entityType: "organization" as const,
    displayName: params.displayName,
    regions: params.regions ?? ["CN"],
    categories: params.categories ?? ["freight"],
    capabilities: params.capabilities ?? ["deliver"],
    visibility: params.visibility,
    registeredBy: params.account.address.toLowerCase() as Address,
  };
  return store.registerSupplierProfile({
    ...fields,
    signature: await params.account.signTypedData(buildSupplierProfileRecordTypedData(fields)),
  });
}

async function registerSignedKyb(
  store: PostgresZhixuRegistryStore,
  params: {
    readonly registrar: PrivateKeyAccount;
    readonly sid: Hex;
    readonly proofHash: Hex;
    readonly registrarName?: string;
    readonly level?: string;
  },
) {
  const fields = {
    chainId: CHAIN_ID,
    sid: params.sid,
    version: 1,
    registrarName: params.registrarName ?? "Gov KYB",
    level: params.level ?? "tier-2",
    status: "attested" as const,
    attestedAt: FIXED_NOW().toISOString(),
    proofHash: params.proofHash,
    registrarAccount: params.registrar.address.toLowerCase() as Address,
  };
  return store.registerSupplierKybAttestation({
    ...fields,
    signature: await params.registrar.signTypedData(
      buildSupplierKybAttestationRecordTypedData(fields),
    ),
  });
}

async function buildSignedPolicyBody(params: {
  readonly publisher: PrivateKeyAccount;
  readonly chainId?: number;
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly version: number;
  readonly rules: readonly VisibilityPolicyRule[];
  readonly registeredBy?: Address;
}) {
  const fields = {
    chainId: params.chainId ?? CHAIN_ID,
    planId: params.planId,
    planHash: params.planHash,
    version: params.version,
    rules: params.rules,
    registeredBy: (params.registeredBy ?? params.publisher.address).toLowerCase() as Address,
  };
  const signature = await params.publisher.signTypedData(
    buildVisibilityPolicyRecordTypedData(fields),
  );
  return { ...fields, signature };
}

async function registerSignedPolicy(
  store: PostgresZhixuRegistryStore,
  params: {
    readonly publisher: PrivateKeyAccount;
    readonly planId: Hex;
    readonly planHash: Hex;
    readonly version: number;
    readonly rules: readonly VisibilityPolicyRule[];
  },
) {
  return store.registerVisibilityPolicy(await buildSignedPolicyBody(params));
}

async function recordSignedDisclosureReceipt(
  store: PostgresZhixuRegistryStore,
  params: {
    readonly viewerAccount: PrivateKeyAccount;
    readonly viewerSid: Hex;
    readonly targetSid: Hex;
    readonly planId: Hex;
    readonly orderId: Hex;
    readonly purpose: string;
    readonly nonce: Hex;
    readonly disclosedHash: Hex;
    readonly salt: Hex;
  },
) {
  const issuedAt = FIXED_NOW_SEC - 10;
  const expiresAt = FIXED_NOW_SEC + 300;
  const viewerSignature = await params.viewerAccount.signTypedData(
    buildDisclosureRequestTypedData({
      chainId: CHAIN_ID,
      viewer: params.viewerAccount.address,
      targetSid: params.targetSid,
      planId: params.planId,
      orderId: params.orderId,
      scope: "profile",
      purpose: params.purpose,
      nonce: params.nonce,
      issuedAt,
      expiresAt,
    }),
  );
  return store.recordDisclosureReceipt({
    chainId: CHAIN_ID,
    viewerAccount: params.viewerAccount.address,
    viewerSid: params.viewerSid,
    targetSid: params.targetSid,
    planId: params.planId,
    orderId: params.orderId,
    scope: "profile",
    purpose: params.purpose,
    disclosedSids: [params.targetSid],
    disclosedHash: params.disclosedHash,
    salt: params.salt,
    nonce: params.nonce,
    issuedAt,
    expiresAt,
    viewerSignature,
  });
}

const schema = `zhixu_store_svc_test_${randomBytes(6).toString("hex")}`;
let admin: Client;
let pool: Pool;
let registry: PostgresZhixuRegistryStore;
let server: Server;
let baseUrl: string;
let httpChainRead: ChainReadStub;

async function withIsolatedRegistry<T>(
  options: { readonly eip1271Verifier?: Eip1271SignatureVerifier },
  run: (ctx: {
    readonly registry: PostgresZhixuRegistryStore;
    readonly pool: Pool;
  }) => Promise<T>,
): Promise<T> {
  const isolatedSchema = `zhixu_store_svc_iso_${randomBytes(6).toString("hex")}`;
  await admin.query(`CREATE SCHEMA ${isolatedSchema}`);
  const isolatedPool = new Pool({
    connectionString: testDatabaseUrl,
    options: `-c search_path=${isolatedSchema}`,
  });
  try {
    await runRegistryMigrations(isolatedPool, { now: FIXED_NOW });
    const isolatedRegistry = new PostgresZhixuRegistryStore({
      pool: isolatedPool,
      now: FIXED_NOW,
      ...(options.eip1271Verifier ? { eip1271Verifier: options.eip1271Verifier } : {}),
    });
    return await run({ registry: isolatedRegistry, pool: isolatedPool });
  } finally {
    await isolatedPool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${isolatedSchema} CASCADE`);
  }
}

beforeAll(async () => {
  admin = new Client({ connectionString: testDatabaseUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.query(`SET search_path TO ${schema}`);
  await runRegistryMigrations(admin, { now: FIXED_NOW });

  pool = new Pool({
    connectionString: testDatabaseUrl,
    options: `-c search_path=${schema}`,
  });
  registry = new PostgresZhixuRegistryStore({ pool, now: FIXED_NOW });

  await registerSignedZhixu(registry, {
    account: publisherAcct,
    planId: PLAN_A,
    planHash: PLAN_HASH_A,
    version: 1,
    displayName: "Cold-Chain Customs Order",
    regions: ["CN", "EU"],
    categories: ["trade"],
    capabilities: ["cold-chain"],
    descriptorUri: "ipfs://cold-chain-v1",
    descriptorHash,
  });
  await registerSignedKyz(registry, {
    attester: registrarAcctA,
    planId: PLAN_A,
    planHash: PLAN_HASH_A,
    descriptorHash,
    attesterName: "Global KYZ Registrar A",
    level: "tier-1",
    attestedAt: "2025-10-01T00:00:00Z",
    expiresAt: "2027-01-01T00:00:00Z",
    proofHash: b32("91"),
    proofUri: "ipfs://kyz-proof-1",
  });
  await registerSignedKyz(registry, {
    attester: registrarAcctB,
    planId: PLAN_A,
    planHash: PLAN_HASH_A,
    descriptorHash,
    attesterName: "Independent KYZ Auditor B",
    level: "tier-2",
    attestedAt: "2025-10-02T00:00:00Z",
    expiresAt: "2027-01-01T00:00:00Z",
    proofHash: b32("93"),
  });
  await registerSignedProfile(registry, {
    account: privateSupplierAcct,
    sid: SID_TARGET,
    visibility: "private",
    displayName: "Bonded Private Carrier",
    regions: ["CN"],
    capabilities: ["cold-chain"],
  });
  await registerSignedProfile(registry, {
    account: publicSupplierAcct,
    sid: SID_PUBLIC,
    visibility: "public",
    displayName: "Public Customs Broker",
    regions: ["EU"],
    categories: ["customs"],
    capabilities: ["clearance"],
  });
  await registerSignedKyb(registry, {
    registrar: registrarAcctA,
    sid: SID_PUBLIC,
    registrarName: "Registrar A",
    level: "tier-1",
    proofHash: b32("90"),
  });
  await registerSignedKyb(registry, {
    registrar: registrarAcctB,
    sid: SID_PUBLIC,
    registrarName: "Registrar B",
    level: "tier-2",
    proofHash: b32("94"),
  });
  await registerSignedKyb(registry, {
    registrar: registrarAcctA,
    sid: SID_TARGET,
    registrarName: "Registrar A",
    level: "tier-2",
    proofHash: b32("92"),
  });
  await registerSignedKyb(registry, {
    registrar: registrarAcctB,
    sid: SID_TARGET,
    registrarName: "Registrar B",
    level: "tier-3",
    proofHash: b32("95"),
  });
  await registerSignedKyb(registry, {
    registrar: registrarAcctA,
    sid: SID_KYB_ONLY,
    registrarName: "Registrar A",
    level: "tier-1",
    proofHash: b32("96"),
  });
  await registerSignedPolicy(registry, {
    publisher: publisherAcct,
    planId: PLAN_A,
    planHash: PLAN_HASH_A,
    version: 1,
    rules: [
      {
        viewerStageId: STAGE_VIEWER,
        targetStageIds: [STAGE_PRIVATE, STAGE_KYB_ONLY],
      },
    ],
  });

  httpChainRead = makeChainReadStub({
    suppliers: [
      makeOnChainSupplier(SID_VIEWER, viewerAcct.address, "active", "2"),
      makeOnChainSupplier(SID_TARGET, privateSupplierAcct.address, "active", "3"),
      makeOnChainSupplier(SID_PUBLIC, publicSupplierAcct.address, "active", "4"),
      makeOnChainSupplier(SID_KYB_ONLY, kybOnlySupplierAcct.address, "active", "5"),
      makeOnChainSupplier(SID_ANONYMOUS, anonymousSupplierAcct.address, "active", "6"),
    ],
    plans: [makeOnChainPlan({ planId: PLAN_A, planHash: PLAN_HASH_A, publisher: publisherAcct.address })],
    orders: [
      makeOrder({
        planId: PLAN_A,
        planHash: PLAN_HASH_A,
        orderId: ORDER_ROOT,
        blockNumber: "9",
        assignments: [
          { stageId: STAGE_VIEWER, supplierId: SID_VIEWER, supplierAccount: viewerAcct.address, blockNumber: "10" },
          { stageId: STAGE_PRIVATE, supplierId: SID_TARGET, supplierAccount: privateSupplierAcct.address, blockNumber: "11" },
          { stageId: STAGE_PUBLIC, supplierId: SID_PUBLIC, supplierAccount: publicSupplierAcct.address, blockNumber: "11" },
          { stageId: STAGE_KYB_ONLY, supplierId: SID_KYB_ONLY, supplierAccount: kybOnlySupplierAcct.address, blockNumber: "11" },
        ],
        submitter: privateSupplierAcct.address,
        signalStageId: STAGE_PRIVATE,
        signalBlock: "12",
      }),
    ],
    meta: SCOPED_META,
    unwatchedPlanIds: [PLAN_UNWATCHED],
    maxScannedBlock: 42n,
  });

  server = await startStoreApiServer({
    config: {
      runtimeEnvironment: "local",
      database: { registryUrl: testDatabaseUrl, migrationsAutoRun: false },
      chainRead: { baseUrl: "http://127.0.0.1:8787" },
      chain: { chainId: CHAIN_ID, stageViewDelegateEnabled: false },
      admin: { tokenHashes: [] },
      api: {
        host: "127.0.0.1",
        port: 0,
        corsAllowedOrigins: ["https://client.example.com"],
      },
    },
    registry,
    chainReadClient: httpChainRead,
    logger: noopLogger,
    now: FIXED_NOW,
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server?.close(() => resolve());
  });
  await pool?.end();
  if (admin) {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});

describe("zhixu-store-service Postgres + HTTP integration", () => {
  it("serves /healthz, /store/plans (all KYZ by default + ?attesters), /store/suppliers (store SID baseline, ?registrars, public vs private vs profile-missing fail-closed, narrowed disclosedHash), anchored /disclosure-receipts with anchorer, and drops /store/compliance-proof-packs", async () => {
    const healthRes = await fetch(`${baseUrl}/healthz`, {
      headers: { origin: "https://client.example.com" },
    });
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("access-control-allow-origin")).toBe("https://client.example.com");
    expect(healthRes.headers.get("access-control-allow-headers")).toContain(
      "x-uvp-disclosure-request",
    );

    const removedProofPackRes = await fetch(
      `${baseUrl}/store/compliance-proof-packs/${PLAN_A}/${ORDER_ROOT}`,
    );
    expect(removedProofPackRes.status).toBe(404);
    expect(await removedProofPackRes.json()).toMatchObject({ error: "not_found" });

    const plansRes = await fetch(`${baseUrl}/store/plans?region=EU&attestedOnly=true`);
    expect(plansRes.status).toBe(200);
    const decodedPlans = decodeStorePlansResponse(await plansRes.json());
    expect(decodedPlans.plans).toHaveLength(1);
    expect(decodedPlans.plans[0]?.attestations).toHaveLength(2);

    const planRes = await fetch(`${baseUrl}/store/plans/${PLAN_A}`);
    expect(planRes.status).toBe(200);
    const decodedPlan = decodeStorePlanResponse(await planRes.json());
    expect(decodedPlan.plan.descriptor?.displayName).toBe("Cold-Chain Customs Order");
    expect(decodedPlan.plan.attestations).toHaveLength(2);
    expect(decodedPlan.plan.attestations.map((a) => a.attesterAccount).sort()).toEqual(
      [registrarAcctA.address.toLowerCase(), registrarAcctB.address.toLowerCase()].sort(),
    );

    const filteredPlanRes = await fetch(
      `${baseUrl}/store/plans/${PLAN_A}?attesters=${registrarAcctB.address}`,
    );
    expect(filteredPlanRes.status).toBe(200);
    const decodedFilteredPlan = decodeStorePlanResponse(await filteredPlanRes.json());
    expect(decodedFilteredPlan.plan.attestations).toHaveLength(1);
    expect(decodedFilteredPlan.plan.attestations[0]?.attesterAccount).toBe(
      registrarAcctB.address.toLowerCase(),
    );

    const policyReadRes = await fetch(`${baseUrl}/store/plans/${PLAN_A}/visibility-policy`);
    expect(policyReadRes.status).toBe(200);
    const decodedPolicy = decodeStoreVisibilityPolicyResponse(await policyReadRes.json());
    expect(decodedPolicy.policy.version).toBe(1);
    expect(decodedPolicy.policy.planId).toBe(PLAN_A);
    expect(decodedPolicy.policy.registeredBy).toBe(publisherAcct.address.toLowerCase());

    const listSuppliersRes = await fetch(`${baseUrl}/store/suppliers?activeOnly=true`);
    expect(listSuppliersRes.status).toBe(200);
    const decodedAnonList = decodeStoreSuppliersResponse(await listSuppliersRes.json());
    const listedSids = decodedAnonList.suppliers.map((s) => s.sid);
    expect(listedSids).toEqual([SID_TARGET, SID_PUBLIC, SID_KYB_ONLY]);
    expect(listedSids).not.toContain(SID_VIEWER);
    expect(listedSids).not.toContain(SID_ANONYMOUS);

    const publicInList = decodedAnonList.suppliers.find((s) => s.sid === SID_PUBLIC);
    expect(publicInList?.profile?.displayName).toBe("Public Customs Broker");
    expect(publicInList?.kybAttestations).toHaveLength(2);
    expect(decodedAnonList.disclosureReceipt).toBeUndefined();

    const privateInList = decodedAnonList.suppliers.find((s) => s.sid === SID_TARGET);
    expect(privateInList?.profile).toBeUndefined();
    expect(privateInList?.kybAttestations).toEqual([]);

    const kybOnlyInList = decodedAnonList.suppliers.find((s) => s.sid === SID_KYB_ONLY);
    expect(kybOnlyInList?.profile).toBeUndefined();
    expect(kybOnlyInList?.kybAttestations).toEqual([]);

    const explicitAnonSidRes = await fetch(`${baseUrl}/store/suppliers?sids=${SID_ANONYMOUS}`);
    expect(explicitAnonSidRes.status).toBe(200);
    const decodedExplicitAnon = decodeStoreSuppliersResponse(await explicitAnonSidRes.json());
    expect(decodedExplicitAnon.suppliers.map((s) => s.sid)).toEqual([SID_ANONYMOUS]);
    expect(decodedExplicitAnon.suppliers[0]?.profile).toBeUndefined();
    expect(decodedExplicitAnon.suppliers[0]?.kybAttestations).toEqual([]);

    const revocationsBeforeHidden = httpChainRead.revocationCalls.length;
    const anonPrivateSingleRes = await fetch(`${baseUrl}/store/suppliers/${SID_TARGET}`);
    expect(anonPrivateSingleRes.status).toBe(200);
    const decodedAnonPrivate = decodeStoreSupplierResponse(await anonPrivateSingleRes.json());
    expect(decodedAnonPrivate.supplier.profile).toBeUndefined();
    expect(decodedAnonPrivate.supplier.kybAttestations).toEqual([]);
    expect(httpChainRead.revocationCalls.length).toBe(revocationsBeforeHidden);

    const anonKybOnlySingleRes = await fetch(`${baseUrl}/store/suppliers/${SID_KYB_ONLY}`);
    expect(anonKybOnlySingleRes.status).toBe(200);
    const decodedAnonKybOnly = decodeStoreSupplierResponse(await anonKybOnlySingleRes.json());
    expect(decodedAnonKybOnly.supplier.profile).toBeUndefined();
    expect(decodedAnonKybOnly.supplier.kybAttestations).toEqual([]);
    expect(httpChainRead.revocationCalls.length).toBe(revocationsBeforeHidden);

    const publicSingleRes = await fetch(`${baseUrl}/store/suppliers/${SID_PUBLIC}`);
    expect(publicSingleRes.status).toBe(200);
    expect(publicSingleRes.headers.get("x-uvp-scanned-block")).toBe("42");
    const decodedPublicSingle = decodeStoreSupplierResponse(await publicSingleRes.json());
    expect(decodedPublicSingle.supplier.profile?.displayName).toBe("Public Customs Broker");
    expect(decodedPublicSingle.supplier.kybAttestations).toHaveLength(2);
    expect(decodedPublicSingle.disclosureReceipt).toBeUndefined();
    expect(
      await registry.listDisclosureReceiptsByTarget({ chainId: CHAIN_ID, targetSid: SID_PUBLIC }),
    ).toEqual([]);

    const filteredPublicSingleRes = await fetch(
      `${baseUrl}/store/suppliers/${SID_PUBLIC}?registrars=${registrarAcctA.address}`,
    );
    expect(filteredPublicSingleRes.status).toBe(200);
    const decodedFilteredPublic = decodeStoreSupplierResponse(await filteredPublicSingleRes.json());
    expect(decodedFilteredPublic.supplier.kybAttestations).toHaveLength(1);
    expect(decodedFilteredPublic.supplier.kybAttestations[0]?.registrarAccount).toBe(
      registrarAcctA.address.toLowerCase(),
    );

    const missingRes = await fetch(`${baseUrl}/store/suppliers/${b32("ff")}`);
    expect(missingRes.status).toBe(404);
    expect(await missingRes.json()).toMatchObject({ error: "chain_supplier_not_found" });

    const profileHeader = await signDisclosureHeader({
      account: viewerAcct,
      targetSid: SID_TARGET,
      planId: PLAN_A,
      orderId: ORDER_ROOT,
      scope: "profile",
      purpose: "audit supplier",
      nonce: b32("a1"),
    });
    const privateAuthRes = await fetch(
      `${baseUrl}/store/suppliers/${SID_TARGET}?planId=${PLAN_A}&orderId=${ORDER_ROOT}`,
      { headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: profileHeader } },
    );
    expect(privateAuthRes.status).toBe(200);
    const decodedPrivateAuth = decodeStoreSupplierResponse(await privateAuthRes.json());
    expect(decodedPrivateAuth.supplier.profile?.displayName).toBe("Bonded Private Carrier");
    expect(decodedPrivateAuth.supplier.kybAttestations).toHaveLength(2);
    expect(decodedPrivateAuth.disclosureReceipt?.viewerSid).toBe(SID_VIEWER);
    expect(decodedPrivateAuth.disclosureReceipt?.policyVersion).toBe(1);
    const expectedNarrowHash = computeCanonicalPayloadHash({
      disclosedSids: [SID_TARGET],
      payload: {
        sid: SID_TARGET,
        profile: decodedPrivateAuth.supplier.profile,
        kybAttestations: decodedPrivateAuth.supplier.kybAttestations,
      },
    });
    expect(decodedPrivateAuth.disclosureReceipt?.disclosedHash).toBe(expectedNarrowHash);

    const replayRes = await fetch(
      `${baseUrl}/store/suppliers/${SID_TARGET}?planId=${PLAN_A}&orderId=${ORDER_ROOT}`,
      { headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: profileHeader } },
    );
    expect(replayRes.status).toBe(409);
    expect(await replayRes.json()).toMatchObject({ error: "disclosure_nonce_replayed" });

    const kybOnlyAuthHeader = await signDisclosureHeader({
      account: viewerAcct,
      targetSid: SID_KYB_ONLY,
      planId: PLAN_A,
      orderId: ORDER_ROOT,
      scope: "profile",
      purpose: "audit kyb-only supplier",
      nonce: b32("a2"),
    });
    const kybOnlyAuthRes = await fetch(
      `${baseUrl}/store/suppliers/${SID_KYB_ONLY}?planId=${PLAN_A}&orderId=${ORDER_ROOT}`,
      { headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: kybOnlyAuthHeader } },
    );
    expect(kybOnlyAuthRes.status).toBe(200);
    const decodedKybOnlyAuth = decodeStoreSupplierResponse(await kybOnlyAuthRes.json());
    expect(decodedKybOnlyAuth.supplier.profile).toBeUndefined();
    expect(decodedKybOnlyAuth.supplier.kybAttestations).toHaveLength(1);
    expect(decodedKybOnlyAuth.disclosureReceipt?.disclosedSids).toEqual([SID_KYB_ONLY]);
    expect(decodedKybOnlyAuth.disclosureReceipt?.disclosedHash).toBe(
      computeCanonicalPayloadHash({
        disclosedSids: [SID_KYB_ONLY],
        payload: {
          sid: SID_KYB_ONLY,
          kybAttestations: decodedKybOnlyAuth.supplier.kybAttestations,
        },
      }),
    );

    const anchorerAddr = anchorerAcct.address.toLowerCase() as Address;
    const anchorResult = await runDisclosureAnchorBatch({
      chainId: CHAIN_ID,
      anchorer: anchorerAddr,
      store: registry,
      anchorRootOnChain: async () => b32("cafe"),
    });
    expect(anchorResult.anchoredCount).toBe(2);
    expect(anchorResult.anchorer).toBe(anchorerAddr);

    const nonSelfHeader = await signDisclosureHeader({
      account: viewerAcct,
      targetSid: SID_TARGET,
      scope: "disclosure_receipts",
      purpose: "inspect someone else",
      nonce: b32("a30"),
    });
    const nonSelfRes = await fetch(`${baseUrl}/store/suppliers/${SID_TARGET}/disclosure-receipts`, {
      headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: nonSelfHeader },
    });
    expect(nonSelfRes.status).toBe(403);
    expect(await nonSelfRes.json()).toMatchObject({ error: "disclosure_receipts_forbidden" });

    const selfReceiptsHeader = await signDisclosureHeader({
      account: privateSupplierAcct,
      targetSid: SID_TARGET,
      scope: "disclosure_receipts",
      purpose: "inspect own ledger",
      nonce: b32("a3"),
    });
    const selfReceiptsRes = await fetch(
      `${baseUrl}/store/suppliers/${SID_TARGET}/disclosure-receipts`,
      { headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: selfReceiptsHeader } },
    );
    expect(selfReceiptsRes.status).toBe(200);
    const decodedReceipts = decodeStoreDisclosureReceiptsResponse(await selfReceiptsRes.json());
    expect(decodedReceipts.receipts).toHaveLength(1);
    const receipt = decodedReceipts.receipts[0]!;
    expect(receipt.anchorRoot).toBe(anchorResult.anchorRoot);
    expect(receipt.anchorer).toBe(anchorerAddr);
    expect(receipt.anchorTxHash).toBe(b32("cafe"));
    const expectedLeaf = computeDisclosureReceiptLeaf({
      chainId: receipt.chainId,
      viewerSid: receipt.viewerSid,
      targetSid: receipt.targetSid,
      planId: receipt.planId,
      orderId: receipt.orderId,
      scope: receipt.scope,
      disclosedHash: receipt.disclosedHash,
      nonce: receipt.nonce,
      salt: receipt.salt,
    });
    expect(
      verifyDisclosureMerkleProof(expectedLeaf, receipt.merkleProof!, receipt.anchorRoot!),
    ).toBe(true);

    const unwatchedRes = await fetch(`${baseUrl}/store/plans/${PLAN_UNWATCHED}`);
    expect(unwatchedRes.status).toBe(422);
    expect(await unwatchedRes.json()).toMatchObject({
      error: "plan_not_watched",
      planId: PLAN_UNWATCHED,
    });

    const behindRes = await fetch(`${baseUrl}/store/plans?minBlock=100`);
    expect(behindRes.status).toBe(503);
    expect(await behindRes.json()).toMatchObject({
      error: "chain_projection_behind_min_block",
      scannedThroughBlock: "42",
      requiredBlock: "100",
    });
  });
});

describe("zhixu-store-service Postgres security, policy mirroring, narrow queries, and anchor invariants", () => {
  it("fails closed with 503 disclosure_receipt_unavailable when Postgres cannot persist the mandatory disclosure receipt", async () => {
    const pubAcct = privateKeyToAccount(generatePrivateKey());
    const vAcct = privateKeyToAccount(generatePrivateKey());
    const tAcct = privateKeyToAccount(generatePrivateKey());

    await withIsolatedRegistry({}, async ({ registry: isoRegistry, pool: isoPool }) => {
      await registerSignedProfile(isoRegistry, {
        account: tAcct,
        sid: SID_TARGET,
        visibility: "private",
        displayName: "Confidential Logistics",
      });
      await registerSignedPolicy(isoRegistry, {
        publisher: pubAcct,
        planId: PLAN_A,
        planHash: PLAN_HASH_A,
        version: 1,
        rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_TARGET] }],
      });
      await isoPool.query("DROP TABLE zhixu_registry_disclosure_receipts");

      const router = createStoreApiRouter({
        registry: isoRegistry,
        chainReadClient: makeChainReadStub({
          suppliers: [
            makeOnChainSupplier(SID_VIEWER, vAcct.address),
            makeOnChainSupplier(SID_TARGET, tAcct.address),
          ],
          plans: [makeOnChainPlan({ planId: PLAN_A, planHash: PLAN_HASH_A, publisher: pubAcct.address })],
          orders: [
            makeOrder({
              planId: PLAN_A,
              planHash: PLAN_HASH_A,
              orderId: ORDER_ROOT,
              assignments: [
                { stageId: STAGE_VIEWER, supplierId: SID_VIEWER, supplierAccount: vAcct.address },
                { stageId: STAGE_TARGET, supplierId: SID_TARGET, supplierAccount: tAcct.address },
              ],
            }),
          ],
        }),
        now: FIXED_NOW,
      });

      const header = await signDisclosureHeader({
        account: vAcct,
        targetSid: SID_TARGET,
        planId: PLAN_A,
        orderId: ORDER_ROOT,
        scope: "profile",
        nonce: b32("101"),
      });
      const res = await router.handle({
        method: "GET",
        pathname: `/store/suppliers/${SID_TARGET}`,
        query: { planId: PLAN_A, orderId: ORDER_ROOT },
        headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: header },
      });
      expect(res).toMatchObject({
        status: 503,
        body: { error: "disclosure_receipt_unavailable", retryable: true },
      });
    });
  });

  it("supports EIP-1271 only for active SIDs, stageViewDelegateChecker via narrow getSupplier, includePrevious, narrow listComplianceCommitments, and profile-filter oracle closure", async () => {
    const pubAAcct = privateKeyToAccount(generatePrivateKey());
    const delegateViewerAcct = privateKeyToAccount(generatePrivateKey());
    const stageContractAcct = "0x000000000000000000000000000000000000cafe" as Address;
    const spoofedAssignmentAddr = "0x000000000000000000000000000000000000dead" as Address;
    const targetAcct = privateKeyToAccount(generatePrivateKey());
    const prevAcct = privateKeyToAccount(generatePrivateKey());

    const eip1271Calls: Address[] = [];
    const eip1271Verifier: Eip1271SignatureVerifier = async ({ account }) => {
      eip1271Calls.push(account);
      return account.toLowerCase() === delegateViewerAcct.address.toLowerCase();
    };
    const delegateCalls: Address[] = [];

    await withIsolatedRegistry({ eip1271Verifier }, async ({ registry: isoRegistry }) => {
      await registerSignedProfile(isoRegistry, {
        account: targetAcct,
        sid: SID_TARGET,
        visibility: "private",
        displayName: "Secret Target",
        regions: ["CN"],
      });
      await registerSignedProfile(isoRegistry, {
        account: prevAcct,
        sid: SID_PREV,
        visibility: "private",
        displayName: "Previous Assignee",
        regions: ["US"],
      });
      await registerSignedPolicy(isoRegistry, {
        publisher: pubAAcct,
        planId: PLAN_A,
        planHash: PLAN_HASH_A,
        version: 2,
        rules: [
          {
            viewerStageId: STAGE_VIEWER,
            targetStageIds: [STAGE_TARGET],
            includePrevious: true,
            requireOnChainCommitment: true,
          },
        ],
      });

      const chainReadClient = makeChainReadStub({
        suppliers: [
          makeOnChainSupplier(SID_VIEWER, delegateViewerAcct.address, "active"),
          makeOnChainSupplier(SID_PUBLIC, stageContractAcct, "unknown"),
          makeOnChainSupplier(SID_TARGET, targetAcct.address, "active"),
          makeOnChainSupplier(SID_PREV, prevAcct.address, "active"),
        ],
        plans: [makeOnChainPlan({ planId: PLAN_A, planHash: PLAN_HASH_A, publisher: pubAAcct.address })],
        orders: [
          makeOrder({
            planId: PLAN_A,
            planHash: PLAN_HASH_A,
            orderId: ORDER_ROOT,
            assignments: [
              {
                stageId: STAGE_VIEWER,
                supplierId: SID_PUBLIC,
                supplierAccount: spoofedAssignmentAddr,
              },
              {
                stageId: STAGE_TARGET,
                supplierId: SID_TARGET,
                supplierAccount: targetAcct.address,
                previousSupplierId: SID_PREV,
              },
            ],
          }),
        ],
      });
      const router = createStoreApiRouter({
        registry: isoRegistry,
        chainReadClient,
        eip1271Verifier,
        stageViewDelegateChecker: async ({ contractAddress, viewerSid }) => {
          delegateCalls.push(contractAddress);
          return (
            contractAddress.toLowerCase() === stageContractAcct.toLowerCase() &&
            viewerSid.toLowerCase() === SID_VIEWER.toLowerCase()
          );
        },
        now: FIXED_NOW,
      });

      const unregisteredHeader = encodeDisclosureRequestHeader({
        chainId: CHAIN_ID,
        viewer: STRANGER_ADDR,
        targetSid: SID_TARGET,
        planId: PLAN_A,
        orderId: ORDER_ROOT,
        scope: "profile",
        purpose: "probe",
        nonce: b32("201"),
        issuedAt: FIXED_NOW_SEC - 5,
        expiresAt: FIXED_NOW_SEC + 60,
        signature: `0x${"ab".repeat(32)}`,
      });
      const unregisteredRes = await router.handle({
        method: "GET",
        pathname: `/store/suppliers/${SID_TARGET}`,
        query: { planId: PLAN_A, orderId: ORDER_ROOT },
        headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: unregisteredHeader },
      });
      expect(unregisteredRes).toMatchObject({
        status: 401,
        body: { error: "invalid_disclosure_request" },
      });
      expect(eip1271Calls).toEqual([]);

      const blockedDelegateHeader = encodeDisclosureRequestHeader({
        chainId: CHAIN_ID,
        viewer: delegateViewerAcct.address,
        targetSid: SID_TARGET,
        planId: PLAN_A,
        orderId: ORDER_ROOT,
        scope: "profile",
        purpose: "inactive contract check",
        nonce: b32("202"),
        issuedAt: FIXED_NOW_SEC - 5,
        expiresAt: FIXED_NOW_SEC + 60,
        signature: `0x${"ab".repeat(32)}`,
      });
      const blockedDelegateRes = await router.handle({
        method: "GET",
        pathname: `/store/suppliers/${SID_TARGET}`,
        query: { planId: PLAN_A, orderId: ORDER_ROOT },
        headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: blockedDelegateHeader },
      });
      expect(blockedDelegateRes.status).toBe(200);
      expect(eip1271Calls).toEqual([delegateViewerAcct.address.toLowerCase()]);
      expect(decodeStoreSupplierResponse(blockedDelegateRes.body).supplier.profile).toBeUndefined();
      expect(delegateCalls).toEqual([]);

      chainReadClient.setSuppliers([
        makeOnChainSupplier(SID_VIEWER, delegateViewerAcct.address, "active"),
        makeOnChainSupplier(SID_PUBLIC, stageContractAcct, "active"),
        makeOnChainSupplier(SID_TARGET, targetAcct.address, "active"),
        makeOnChainSupplier(SID_PREV, prevAcct.address, "active"),
      ]);

      const oracleProbeHeader = await signDisclosureHeader({
        account: delegateViewerAcct,
        planId: PLAN_A,
        orderId: ORDER_ROOT,
        scope: "profile",
        nonce: b32("203"),
      });
      const oracleProbeRes = await router.handle({
        method: "GET",
        pathname: "/store/suppliers",
        query: { planId: PLAN_A, orderId: ORDER_ROOT, region: "NO_SUCH_REGION" },
        headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: oracleProbeHeader },
      });
      expect(oracleProbeRes).toMatchObject({
        status: 403,
        body: { error: "onchain_disclosure_commitment_required" },
      });
      expect(delegateCalls).toEqual([stageContractAcct]);
      expect(chainReadClient.commitmentCalls).toHaveLength(1);

      const listHeader = await signDisclosureHeader({
        account: delegateViewerAcct,
        planId: PLAN_A,
        orderId: ORDER_ROOT,
        scope: "profile",
        nonce: b32("204"),
      });
      const commitment = computeDisclosureCommitment({
        chainId: CHAIN_ID,
        viewer: delegateViewerAcct.address,
        planId: PLAN_A,
        orderId: ORDER_ROOT,
        scope: "profile",
        purpose: "compliance_audit",
        nonce: b32("204"),
      });
      chainReadClient.setCommitments([
        {
          anchorAddress: ANCHOR_ADDR,
          committer: delegateViewerAcct.address.toLowerCase() as Address,
          blindedReceiptHash: commitment,
          committedAt: FIXED_NOW_SEC,
          transactionHash: b32("cc"),
          blockNumber: "19",
        },
      ]);
      const listRes = await router.handle({
        method: "GET",
        pathname: "/store/suppliers",
        query: { planId: PLAN_A, orderId: ORDER_ROOT, sids: `${SID_TARGET},${SID_PREV}` },
        headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: listHeader },
      });
      expect(listRes.status).toBe(200);
      const decodedList = decodeStoreSuppliersResponse(listRes.body);
      expect(decodedList.suppliers.map((s) => s.profile?.displayName)).toEqual([
        "Secret Target",
        "Previous Assignee",
      ]);
      expect(decodedList.disclosureReceipt?.commitmentTxHash).toBe(b32("cc"));
      expect(decodedList.disclosureReceipt?.disclosedHash).toBe(
        computeCanonicalPayloadHash({
          disclosedSids: [SID_TARGET, SID_PREV].sort(),
          payload: decodedList.suppliers.map((s) => ({
            sid: s.sid,
            profile: s.profile,
            kybAttestations: s.kybAttestations,
          })),
        }),
      );
      expect(chainReadClient.commitmentCalls).toHaveLength(2);
      expect(chainReadClient.commitmentCalls[1]).toMatchObject({
        committer: delegateViewerAcct.address.toLowerCase(),
        hashes: [commitment],
      });
    });
  });

  it("validates public POST /store/visibility-policies against finalized on-chain plan/publisher before EIP-1271, enforces monotonic version and 64-version cap, and serves GET /store/plans/:planId/visibility-policy", async () => {
    const pubAcct = privateKeyToAccount(generatePrivateKey());
    const strangerAcct = privateKeyToAccount(generatePrivateKey());
    const eip1271Calls: Address[] = [];

    await withIsolatedRegistry(
      {
        eip1271Verifier: async ({ account }) => {
          eip1271Calls.push(account);
          return false;
        },
      },
      async ({ registry: isoRegistry }) => {
        const chainReadClient = makeChainReadStub({
          plans: [
            makeOnChainPlan({
              planId: PLAN_A,
              planHash: PLAN_HASH_A,
              publisher: pubAcct.address,
              finalized: true,
            }),
            makeOnChainPlan({
              planId: PLAN_COMMITTED_ONLY,
              planHash: PLAN_HASH_C,
              publisher: pubAcct.address,
              finalized: false,
            }),
          ],
        });

        const adminToken = "strict-prod-admin-token";
        const securedServer = await startStoreApiServer({
          config: {
            runtimeEnvironment: "production",
            database: { registryUrl: testDatabaseUrl, migrationsAutoRun: false },
            chainRead: { baseUrl: "http://127.0.0.1:8787" },
            chain: { chainId: CHAIN_ID, stageViewDelegateEnabled: false },
            admin: { tokenHashes: [hashAdminToken(adminToken)] },
            api: { host: "127.0.0.1", port: 0, corsAllowedOrigins: [] },
          },
          registry: isoRegistry,
          chainReadClient,
          logger: noopLogger,
          now: FIXED_NOW,
        });

        try {
          const addr = securedServer.address() as AddressInfo;
          const securedUrl = `http://127.0.0.1:${addr.port}`;

          const missingPlanRead = await fetch(
            `${securedUrl}/store/plans/${b32("ee")}/visibility-policy`,
          );
          expect(missingPlanRead.status).toBe(404);
          expect(await missingPlanRead.json()).toMatchObject({ error: "chain_plan_not_found" });

          const missingPolicyRead = await fetch(
            `${securedUrl}/store/plans/${PLAN_A}/visibility-policy`,
          );
          expect(missingPolicyRead.status).toBe(404);
          expect(await missingPolicyRead.json()).toMatchObject({
            error: "visibility_policy_not_found",
          });

          const badContentType = await fetch(`${securedUrl}/store/visibility-policies`, {
            method: "POST",
            headers: { "content-type": "text/plain" },
            body: JSON.stringify({}),
          });
          expect(badContentType.status).toBe(415);
          expect(await badContentType.json()).toMatchObject({ error: "unsupported_media_type" });

          const badMethod = await fetch(`${securedUrl}/store/visibility-policies`, {
            method: "GET",
          });
          expect(badMethod.status).toBe(405);
          expect(await badMethod.json()).toMatchObject({ error: "method_not_allowed" });

          const getPlanCallsBeforeInvalid = chainReadClient.getPlanCalls.length;
          const invalidFields = await fetch(`${securedUrl}/store/visibility-policies`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ chainId: 0, planId: "bad" }),
          });
          expect(invalidFields.status).toBe(400);
          expect(await invalidFields.json()).toMatchObject({ error: "registry_input_invalid" });

          const missingVersionRules = await fetch(`${securedUrl}/store/visibility-policies`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              chainId: CHAIN_ID,
              planId: PLAN_A,
              planHash: PLAN_HASH_A,
              registeredBy: pubAcct.address,
              signature: `0x${"ab".repeat(32)}`,
            }),
          });
          expect(missingVersionRules.status).toBe(400);
          expect(await missingVersionRules.json()).toMatchObject({
            error: "registry_input_invalid",
          });

          const missingSignature = await fetch(`${securedUrl}/store/visibility-policies`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              chainId: CHAIN_ID,
              planId: PLAN_A,
              planHash: PLAN_HASH_A,
              version: 1,
              rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_TARGET] }],
              registeredBy: pubAcct.address,
            }),
          });
          expect(missingSignature.status).toBe(400);
          expect(await missingSignature.json()).toMatchObject({
            error: "registry_signature_invalid",
          });

          const legacyViaDockId = await fetch(`${securedUrl}/store/visibility-policies`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              chainId: CHAIN_ID,
              planId: PLAN_A,
              planHash: PLAN_HASH_A,
              version: 1,
              rules: [
                {
                  viewerStageId: STAGE_VIEWER,
                  targetStageIds: [STAGE_TARGET],
                  viaDockId: b32("77"),
                },
              ],
              registeredBy: pubAcct.address,
              signature: `0x${"ab".repeat(32)}`,
            }),
          });
          expect(legacyViaDockId.status).toBe(400);
          expect(await legacyViaDockId.json()).toMatchObject({
            error: "registry_input_invalid",
          });
          expect(chainReadClient.getPlanCalls.length).toBe(getPlanCallsBeforeInvalid);

          const unknownPlanBody = await buildSignedPolicyBody({
            publisher: pubAcct,
            planId: b32("ee"),
            planHash: PLAN_HASH_A,
            version: 1,
            rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_TARGET] }],
          });
          const unknownPlanRes = await fetch(`${securedUrl}/store/visibility-policies`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...unknownPlanBody, signature: `0x${"ab".repeat(32)}` }),
          });
          expect(unknownPlanRes.status).toBe(404);
          expect(await unknownPlanRes.json()).toMatchObject({ error: "chain_plan_not_found" });

          const unfinalizedBody = await buildSignedPolicyBody({
            publisher: pubAcct,
            planId: PLAN_COMMITTED_ONLY,
            planHash: PLAN_HASH_C,
            version: 1,
            rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_TARGET] }],
          });
          const unfinalizedRes = await fetch(`${securedUrl}/store/visibility-policies`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...unfinalizedBody, signature: `0x${"ab".repeat(32)}` }),
          });
          expect(unfinalizedRes.status).toBe(404);
          expect(await unfinalizedRes.json()).toMatchObject({ error: "chain_plan_not_found" });

          const wrongChainBody = await buildSignedPolicyBody({
            publisher: pubAcct,
            chainId: 84532,
            planId: PLAN_A,
            planHash: PLAN_HASH_A,
            version: 1,
            rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_TARGET] }],
          });
          const wrongChainRes = await fetch(`${securedUrl}/store/visibility-policies`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...wrongChainBody, signature: `0x${"ab".repeat(32)}` }),
          });
          expect(wrongChainRes.status).toBe(400);
          expect(await wrongChainRes.json()).toMatchObject({
            error: "visibility_policy_chain_id_mismatch",
          });

          const wrongHashBody = await buildSignedPolicyBody({
            publisher: pubAcct,
            planId: PLAN_A,
            planHash: PLAN_HASH_B,
            version: 1,
            rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_TARGET] }],
          });
          const wrongHashRes = await fetch(`${securedUrl}/store/visibility-policies`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...wrongHashBody, signature: `0x${"ab".repeat(32)}` }),
          });
          expect(wrongHashRes.status).toBe(409);
          expect(await wrongHashRes.json()).toMatchObject({
            error: "visibility_policy_plan_hash_mismatch",
          });

          const wrongPublisherBody = await buildSignedPolicyBody({
            publisher: strangerAcct,
            planId: PLAN_A,
            planHash: PLAN_HASH_A,
            version: 1,
            rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_TARGET] }],
          });
          const wrongPublisherRes = await fetch(`${securedUrl}/store/visibility-policies`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...wrongPublisherBody, signature: `0x${"ab".repeat(32)}` }),
          });
          expect(wrongPublisherRes.status).toBe(403);
          expect(await wrongPublisherRes.json()).toMatchObject({
            error: "visibility_policy_publisher_mismatch",
          });
          expect(eip1271Calls).toEqual([]);

          const forgedSigBody = await buildSignedPolicyBody({
            publisher: strangerAcct,
            planId: PLAN_A,
            planHash: PLAN_HASH_A,
            version: 1,
            rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_TARGET] }],
            registeredBy: pubAcct.address,
          });
          const forgedSigRes = await fetch(`${securedUrl}/store/visibility-policies`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(forgedSigBody),
          });
          expect(forgedSigRes.status).toBe(400);
          expect(await forgedSigRes.json()).toMatchObject({ error: "registry_signature_invalid" });

          const v2Body = await buildSignedPolicyBody({
            publisher: pubAcct,
            planId: PLAN_A,
            planHash: PLAN_HASH_A,
            version: 2,
            rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_TARGET] }],
          });
          const v2Res = await fetch(`${securedUrl}/store/visibility-policies`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(v2Body),
          });
          expect(v2Res.status).toBe(201);
          const decodedV2 = decodeStoreAdminVisibilityPolicyRecordResponse(await v2Res.json());
          expect(decodedV2.record.version).toBe(2);

          const eip1271CallsBeforeStale = eip1271Calls.length;
          const staleFakeContractRes = await fetch(`${securedUrl}/store/visibility-policies`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              chainId: CHAIN_ID,
              planId: PLAN_A,
              planHash: PLAN_HASH_A,
              version: 1,
              rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_TARGET] }],
              registeredBy: pubAcct.address,
              signature: "0x00",
            }),
          });
          expect(staleFakeContractRes.status).toBe(409);
          expect(await staleFakeContractRes.json()).toMatchObject({
            error: "registry_entry_conflict",
            key: { version: 1, currentMaxVersion: 2 },
          });
          expect(eip1271Calls.length).toBe(eip1271CallsBeforeStale);

          const v1BackfillBody = await buildSignedPolicyBody({
            publisher: pubAcct,
            planId: PLAN_A,
            planHash: PLAN_HASH_A,
            version: 1,
            rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_TARGET] }],
          });
          const nonMonotonicRes = await fetch(`${securedUrl}/store/visibility-policies`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(v1BackfillBody),
          });
          expect(nonMonotonicRes.status).toBe(409);
          expect(await nonMonotonicRes.json()).toMatchObject({
            error: "registry_entry_conflict",
            key: { version: 1, currentMaxVersion: 2 },
          });

          const duplicateV2Res = await fetch(`${securedUrl}/store/visibility-policies`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(v2Body),
          });
          expect(duplicateV2Res.status).toBe(409);
          expect(await duplicateV2Res.json()).toMatchObject({ error: "registry_entry_conflict" });

          for (let i = 1; i < REGISTRY_DEFAULT_MAX_VISIBILITY_POLICY_VERSIONS; i += 1) {
            await registerSignedPolicy(isoRegistry, {
              publisher: pubAcct,
              planId: PLAN_A,
              planHash: PLAN_HASH_A,
              version: 2 + i,
              rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_TARGET] }],
            });
          }

          const cappedVersion = 2 + REGISTRY_DEFAULT_MAX_VISIBILITY_POLICY_VERSIONS;
          const eip1271CallsBeforeOverCap = eip1271Calls.length;
          const overCapFakeContractRes = await fetch(`${securedUrl}/store/visibility-policies`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              chainId: CHAIN_ID,
              planId: PLAN_A,
              planHash: PLAN_HASH_A,
              version: cappedVersion,
              rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_TARGET] }],
              registeredBy: pubAcct.address,
              signature: "0x00",
            }),
          });
          expect(overCapFakeContractRes.status).toBe(409);
          expect(await overCapFakeContractRes.json()).toMatchObject({
            error: "registry_entry_conflict",
            key: {
              versionCount: REGISTRY_DEFAULT_MAX_VISIBILITY_POLICY_VERSIONS,
              maxVersionsPerKey: REGISTRY_DEFAULT_MAX_VISIBILITY_POLICY_VERSIONS,
            },
          });
          expect(eip1271Calls.length).toBe(eip1271CallsBeforeOverCap);

          const overCapBody = await buildSignedPolicyBody({
            publisher: pubAcct,
            planId: PLAN_A,
            planHash: PLAN_HASH_A,
            version: cappedVersion,
            rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_TARGET] }],
          });
          const overCapRes = await fetch(`${securedUrl}/store/visibility-policies`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(overCapBody),
          });
          expect(overCapRes.status).toBe(409);
          expect(await overCapRes.json()).toMatchObject({
            error: "registry_entry_conflict",
            key: {
              versionCount: REGISTRY_DEFAULT_MAX_VISIBILITY_POLICY_VERSIONS,
              maxVersionsPerKey: REGISTRY_DEFAULT_MAX_VISIBILITY_POLICY_VERSIONS,
            },
          });

          const strangerHigherPolicyBody = await buildSignedPolicyBody({
            publisher: strangerAcct,
            planId: PLAN_A,
            planHash: PLAN_HASH_A,
            version: cappedVersion + 100,
            rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_PUBLIC] }],
          });
          const adminStrangerPolicyRes = await fetch(
            `${securedUrl}/admin/store/visibility-policies`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                [ZHIXU_ADMIN_TOKEN_HEADER]: adminToken,
              },
              body: JSON.stringify(strangerHigherPolicyBody),
            },
          );
          expect(adminStrangerPolicyRes.status).toBe(201);

          const latestPolicyRes = await fetch(
            `${securedUrl}/store/plans/${PLAN_A}/visibility-policy`,
          );
          expect(latestPolicyRes.status).toBe(200);
          const decodedLatestPolicy = decodeStoreVisibilityPolicyResponse(
            await latestPolicyRes.json(),
          );
          expect(decodedLatestPolicy.policy.registeredBy).toBe(pubAcct.address.toLowerCase());
          expect(decodedLatestPolicy.policy.version).toBe(cappedVersion - 1);
        } finally {
          await new Promise<void>((resolveClose) => {
            securedServer.close(() => resolveClose());
          });
        }
      },
    );
  });

  it("recovers runDisclosureAnchorBatch only when on-chain anchoredAt > 0, persists anchorer, and never fabricates ZERO_BYTES32 anchorTxHash", async () => {
    const auditorAcct = privateKeyToAccount(generatePrivateKey());
    const keeperAnchorer = privateKeyToAccount(generatePrivateKey()).address.toLowerCase() as Address;

    await withIsolatedRegistry({}, async ({ registry: isoRegistry }) => {
      await recordSignedDisclosureReceipt(isoRegistry, {
        viewerAccount: auditorAcct,
        viewerSid: SID_VIEWER,
        targetSid: SID_TARGET,
        planId: PLAN_A,
        orderId: ORDER_ROOT,
        purpose: "audit",
        nonce: b32("c1"),
        disclosedHash: b32("aa"),
        salt: b32("bb"),
      });

      let submitted = false;
      const preCheckRes = await runDisclosureAnchorBatch({
        chainId: CHAIN_ID,
        anchorer: keeperAnchorer,
        store: isoRegistry,
        findAnchoredRootOnChain: async () => ({
          anchoredAt: FIXED_NOW_SEC,
          transactionHash: b32("7777"),
        }),
        anchorRootOnChain: async () => {
          submitted = true;
          return b32("9999");
        },
      });
      expect(submitted).toBe(false);
      expect(preCheckRes.anchoredCount).toBe(1);
      expect(preCheckRes.anchorer).toBe(keeperAnchorer);
      expect(preCheckRes.anchorTxHash).toBe(b32("7777"));
      expect(await isoRegistry.listUnanchoredDisclosureReceipts({ chainId: CHAIN_ID })).toEqual([]);

      await recordSignedDisclosureReceipt(isoRegistry, {
        viewerAccount: auditorAcct,
        viewerSid: SID_VIEWER,
        targetSid: SID_TARGET,
        planId: PLAN_A,
        orderId: ORDER_ROOT,
        purpose: "audit-2",
        nonce: b32("c2"),
        disclosedHash: b32("ab"),
        salt: b32("bc"),
      });

      await expect(
        runDisclosureAnchorBatch({
          chainId: CHAIN_ID,
          anchorer: keeperAnchorer,
          store: isoRegistry,
          anchorRootOnChain: async () => {
            throw new Error("execution reverted: custom error RootAlreadyAnchored()");
          },
        }),
      ).rejects.toThrow("RootAlreadyAnchored");
      expect(await isoRegistry.listUnanchoredDisclosureReceipts({ chainId: CHAIN_ID })).toHaveLength(1);

      await expect(
        runDisclosureAnchorBatch({
          chainId: CHAIN_ID,
          anchorer: keeperAnchorer,
          store: isoRegistry,
          findAnchoredRootOnChain: async () => ({ anchoredAt: 0 }),
          anchorRootOnChain: async () => {
            throw new Error("execution reverted: custom error RootAlreadyAnchored()");
          },
        }),
      ).rejects.toThrow("RootAlreadyAnchored");
      expect(await isoRegistry.listUnanchoredDisclosureReceipts({ chainId: CHAIN_ID })).toHaveLength(1);

      let findCalls = 0;
      const revertRecoverRes = await runDisclosureAnchorBatch({
        chainId: CHAIN_ID,
        anchorer: keeperAnchorer,
        store: isoRegistry,
        findAnchoredRootOnChain: async () => {
          findCalls += 1;
          return findCalls === 1 ? undefined : { anchoredAt: FIXED_NOW_SEC };
        },
        anchorRootOnChain: async () => {
          throw new Error("execution reverted: custom error RootAlreadyAnchored()");
        },
      });
      expect(revertRecoverRes.anchoredCount).toBe(1);
      expect(revertRecoverRes.anchorer).toBe(keeperAnchorer);
      expect(revertRecoverRes.anchorRoot).toMatch(/^0x[0-9a-f]{64}$/);
      expect(revertRecoverRes.anchorTxHash).toBeUndefined();
      expect(await isoRegistry.listUnanchoredDisclosureReceipts({ chainId: CHAIN_ID })).toEqual([]);
      const targetReceipts = await isoRegistry.listDisclosureReceiptsByTarget({
        chainId: CHAIN_ID,
        targetSid: SID_TARGET,
      });
      const recovered = targetReceipts.find((r) => r.nonce === b32("c2"));
      expect(recovered?.anchorRoot).toBe(revertRecoverRes.anchorRoot);
      expect(recovered?.anchorer).toBe(keeperAnchorer);
      expect(recovered?.anchorTxHash).toBeUndefined();
    });
  });

  it("prevents stranger descriptor hijacking, returns all KYZ & KYB without registrar filtering, reflects narrow listComplianceRevocations, filters attestedOnly with asOf, and redacts transport errors", async () => {
    const pubAAcct = privateKeyToAccount(generatePrivateKey());
    const pubBAcct = privateKeyToAccount(generatePrivateKey());
    const strangerAcct = privateKeyToAccount(generatePrivateKey());
    const attesterAAcct = privateKeyToAccount(generatePrivateKey());
    const attesterBAcct = privateKeyToAccount(generatePrivateKey());
    const supplierAcct = privateKeyToAccount(generatePrivateKey());
    const attesterA = attesterAAcct.address.toLowerCase() as Address;
    const attesterB = attesterBAcct.address.toLowerCase() as Address;
    const proofHashA = b32("91");
    const proofHashB = b32("92");
    const kybProofHash = b32("97");
    const revokedKyzUid = computeZhixuAttestationUid({
      chainId: CHAIN_ID,
      planId: PLAN_B,
      planHash: PLAN_HASH_B,
      descriptorHash: DESC_HASH_V1,
      attesterAccount: attesterA,
      version: 1,
      proofHash: proofHashB,
    });
    const revokedKybUid = computeKybAttestationUid({
      chainId: CHAIN_ID,
      sid: SID_PUBLIC,
      registrarAccount: attesterA,
      version: 1,
      proofHash: kybProofHash,
    });

    await withIsolatedRegistry({}, async ({ registry: isoRegistry }) => {
      await registerSignedZhixu(isoRegistry, {
        account: strangerAcct,
        planId: PLAN_A,
        planHash: PLAN_HASH_A,
        version: 99,
        displayName: "Hijacked Plan",
        regions: ["EU"],
        categories: ["trade"],
        capabilities: ["spoof"],
        descriptorHash: b32("ee"),
      });
      await registerSignedZhixu(isoRegistry, {
        account: pubAAcct,
        planId: PLAN_A,
        planHash: PLAN_HASH_A,
        version: 2,
        displayName: "Official Trade Plan v2",
        regions: ["EU"],
        categories: ["trade"],
        capabilities: ["customs"],
        descriptorUri: "ipfs://plan-a-v2",
        descriptorHash: DESC_HASH_V2,
      });
      await registerSignedZhixu(isoRegistry, {
        account: pubBAcct,
        planId: PLAN_B,
        planHash: PLAN_HASH_B,
        version: 1,
        displayName: "Official Logistics Plan",
        regions: ["EU"],
        categories: ["trade"],
        capabilities: ["inspection"],
        descriptorUri: "ipfs://plan-b-v1",
        descriptorHash: DESC_HASH_V1,
      });
      await registerSignedKyz(isoRegistry, {
        attester: attesterAAcct,
        planId: PLAN_A,
        planHash: PLAN_HASH_A,
        descriptorHash: DESC_HASH_V1,
        attesterName: "Attester A",
        level: "gold",
        attestedAt: "2025-10-01T00:00:00Z",
        expiresAt: "2025-10-08T00:00:00Z",
        proofHash: proofHashA,
      });
      await registerSignedKyz(isoRegistry, {
        attester: attesterBAcct,
        planId: PLAN_A,
        planHash: PLAN_HASH_A,
        descriptorHash: DESC_HASH_V2,
        attesterName: "External Audit",
        level: "silver",
        attestedAt: "2025-10-01T00:00:00Z",
        expiresAt: "2025-10-08T00:00:00Z",
        proofHash: proofHashA,
      });
      await registerSignedKyz(isoRegistry, {
        attester: attesterAAcct,
        planId: PLAN_B,
        planHash: PLAN_HASH_B,
        descriptorHash: DESC_HASH_V1,
        attesterName: "Attester A",
        level: "gold",
        attestedAt: "2025-10-01T00:00:00Z",
        proofHash: proofHashB,
      });
      await registerSignedProfile(isoRegistry, {
        account: supplierAcct,
        sid: SID_PUBLIC,
        visibility: "public",
        displayName: "Public Supplier",
      });
      await registerSignedKyb(isoRegistry, {
        registrar: attesterAAcct,
        sid: SID_PUBLIC,
        registrarName: "Attester A",
        proofHash: kybProofHash,
      });
      await registerSignedKyb(isoRegistry, {
        registrar: attesterBAcct,
        sid: SID_PUBLIC,
        registrarName: "External Audit",
        proofHash: b32("98"),
      });

      const chainReadClient = makeChainReadStub({
        suppliers: [makeOnChainSupplier(SID_PUBLIC, supplierAcct.address, "active")],
        plans: [
          makeOnChainPlan({ planId: PLAN_A, planHash: PLAN_HASH_A, publisher: pubAAcct.address }),
          makeOnChainPlan({ planId: PLAN_B, planHash: PLAN_HASH_B, publisher: pubBAcct.address }),
        ],
        revocations: [
          {
            anchorAddress: ANCHOR_ADDR,
            revoker: attesterA,
            uid: revokedKyzUid,
            revokedAt: 1_760_000_050,
          },
          {
            anchorAddress: ANCHOR_ADDR,
            revoker: attesterA,
            uid: revokedKybUid,
            revokedAt: 1_760_000_060,
          },
        ],
      });
      const router = createStoreApiRouter({
        registry: isoRegistry,
        chainReadClient,
        now: FIXED_NOW,
      });

      const planARes = await router.handle({ method: "GET", pathname: `/store/plans/${PLAN_A}` });
      expect(planARes.status).toBe(200);
      const decodedA = decodeStorePlanResponse(planARes.body);
      expect(decodedA.plan.descriptor?.displayName).toBe("Official Trade Plan v2");
      expect(decodedA.plan.attestations).toHaveLength(2);
      expect(
        decodedA.plan.attestations.find((a) => a.attesterAccount === attesterA),
      ).toMatchObject({
        descriptorHash: DESC_HASH_V1,
        descriptorMatchesCurrent: false,
      });
      expect(
        decodedA.plan.attestations.find((a) => a.attesterAccount === attesterB),
      ).toMatchObject({
        descriptorHash: DESC_HASH_V2,
        descriptorMatchesCurrent: true,
      });

      const explicitRes = await router.handle({
        method: "GET",
        pathname: `/store/plans/${PLAN_A}`,
        query: { attesters: attesterB },
      });
      const decodedExplicit = decodeStorePlanResponse(explicitRes.body);
      expect(decodedExplicit.plan.attestations).toHaveLength(1);
      expect(decodedExplicit.plan.attestations[0]).toMatchObject({
        attesterAccount: attesterB,
        descriptorMatchesCurrent: true,
      });

      const planBRes = await router.handle({ method: "GET", pathname: `/store/plans/${PLAN_B}` });
      expect(decodeStorePlanResponse(planBRes.body).plan.attestations[0]).toMatchObject({
        attestationUid: revokedKyzUid,
        status: "revoked",
        onChainRevokedAt: "1760000050",
      });

      const supplierRes = await router.handle({
        method: "GET",
        pathname: `/store/suppliers/${SID_PUBLIC}`,
      });
      expect(supplierRes.status).toBe(200);
      const decodedSupplier = decodeStoreSupplierResponse(supplierRes.body);
      expect(decodedSupplier.supplier.kybAttestations).toHaveLength(2);
      expect(
        decodedSupplier.supplier.kybAttestations.find((k) => k.registrarAccount === attesterA),
      ).toMatchObject({
        attestationUid: revokedKybUid,
        status: "revoked",
        onChainRevokedAt: "1760000060",
      });
      expect(
        decodedSupplier.supplier.kybAttestations.find((k) => k.registrarAccount === attesterB),
      ).toMatchObject({
        status: "attested",
      });

      const filteredSupplierListRes = await router.handle({
        method: "GET",
        pathname: "/store/suppliers",
        query: { registrars: attesterB },
      });
      expect(filteredSupplierListRes.status).toBe(200);
      const decodedFilteredList = decodeStoreSuppliersResponse(filteredSupplierListRes.body);
      expect(decodedFilteredList.suppliers[0]?.kybAttestations).toHaveLength(1);
      expect(decodedFilteredList.suppliers[0]?.kybAttestations[0]?.registrarAccount).toBe(
        attesterB,
      );

      const expiredAtNow = await router.handle({
        method: "GET",
        pathname: "/store/plans",
        query: { attestedOnly: "true" },
      });
      expect(decodeStorePlansResponse(expiredAtNow.body).plans).toEqual([]);

      const activeAtAsOf = await router.handle({
        method: "GET",
        pathname: "/store/plans",
        query: { attestedOnly: "true", asOf: "2025-10-05T00:00:00Z" },
      });
      expect(decodeStorePlansResponse(activeAtAsOf.body).plans.map((p) => p.planId)).toEqual([
        PLAN_A,
      ]);

      const downRouter = createStoreApiRouter({
        registry: isoRegistry,
        chainReadClient: makeChainReadStub({ transportError: true }),
        now: FIXED_NOW,
      });
      const downRes = await downRouter.handle({ method: "GET", pathname: "/store/plans" });
      expect(downRes).toMatchObject({
        status: 503,
        body: { error: "chain_read_unavailable", retryable: true },
      });
      expect((downRes.body as { message: string }).message).not.toContain("secret:pw");
    });
  });

  it("enforces fail-closed admin auth, HTTP body/Host guards, and round-trips all 5 /admin/store/* write endpoints", async () => {
    const adminToken = "zhixu-store-admin-test-token-2026";
    const tokenHash = hashAdminToken(adminToken);
    const pubAcct = privateKeyToAccount(generatePrivateKey());
    const regAcct = privateKeyToAccount(generatePrivateKey());
    const supAcct = privateKeyToAccount(generatePrivateKey());
    const strangerAcct = privateKeyToAccount(generatePrivateKey());

    await withIsolatedRegistry({}, async ({ registry: isoRegistry }) => {
      const chainReadClient = makeChainReadStub({
        suppliers: [makeOnChainSupplier(SID_TARGET, supAcct.address, "active")],
        plans: [makeOnChainPlan({ planId: PLAN_A, planHash: PLAN_HASH_A, publisher: pubAcct.address })],
      });

      const disabledRouter = createStoreApiRouter({
        registry: isoRegistry,
        chainReadClient,
        now: FIXED_NOW,
      });
      const disabledRes = await disabledRouter.handle({
        method: "POST",
        pathname: "/admin/store/zhixu-records",
        body: {},
      });
      expect(disabledRes).toMatchObject({
        status: 403,
        body: { error: "admin_writes_disabled" },
      });

      const securedServer = await startStoreApiServer({
        config: {
          runtimeEnvironment: "production",
          database: { registryUrl: testDatabaseUrl, migrationsAutoRun: false },
          chainRead: { baseUrl: "http://127.0.0.1:8787" },
          chain: { chainId: CHAIN_ID, stageViewDelegateEnabled: false },
          admin: { tokenHashes: [tokenHash] },
          api: {
            host: "127.0.0.1",
            port: 0,
            corsAllowedOrigins: [],
          },
        },
        registry: isoRegistry,
        chainReadClient,
        logger: noopLogger,
        now: FIXED_NOW,
      });

      try {
        const addr = securedServer.address() as AddressInfo;
        const securedUrl = `http://127.0.0.1:${addr.port}`;

        const badHostStatus = await new Promise<{ status: number; body: string }>(
          (resolveReq, rejectReq) => {
            const req = httpRequest(
              {
                host: "127.0.0.1",
                port: addr.port,
                path: "/healthz",
                method: "GET",
                headers: { host: "bad host:invalid" },
              },
              (res) => {
                let data = "";
                res.on("data", (chunk) => {
                  data += String(chunk);
                });
                res.on("end", () => resolveReq({ status: res.statusCode ?? 0, body: data }));
              },
            );
            req.on("error", rejectReq);
            req.end();
          },
        );
        expect(badHostStatus.status).toBe(400);
        expect(JSON.parse(badHostStatus.body)).toMatchObject({ error: "invalid_request_url" });

        const invalidJsonRes = await fetch(`${securedUrl}/admin/store/zhixu-records`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [ZHIXU_ADMIN_TOKEN_HEADER]: adminToken,
          },
          body: "{not-json",
        });
        expect(invalidJsonRes.status).toBe(400);
        expect(await invalidJsonRes.json()).toMatchObject({ error: "invalid_json" });

        const oversizedRes = await fetch(`${securedUrl}/admin/store/zhixu-records`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [ZHIXU_ADMIN_TOKEN_HEADER]: adminToken,
          },
          body: JSON.stringify({ pad: "a".repeat(1_050_000) }),
        });
        expect(oversizedRes.status).toBe(413);
        expect(await oversizedRes.json()).toMatchObject({ error: "payload_too_large" });

        const postAdmin = (path: string, body: unknown, token?: string) =>
          fetch(`${securedUrl}${path}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(token !== undefined ? { [ZHIXU_ADMIN_TOKEN_HEADER]: token } : {}),
            },
            body: JSON.stringify(body),
          });

        const zhixuFields = {
          chainId: CHAIN_ID,
          planId: PLAN_A,
          planHash: PLAN_HASH_A,
          version: 1,
          displayName: "Admin Registered Plan",
          regions: ["CN"],
          categories: ["trade"],
          capabilities: ["cold-chain"],
          descriptorUri: "ipfs://admin-plan-v1",
          descriptorHash,
          registeredBy: pubAcct.address,
        };
        const zhixuSig = await pubAcct.signTypedData(buildZhixuRecordTypedData(zhixuFields));
        const forgedSig = await strangerAcct.signTypedData(buildZhixuRecordTypedData(zhixuFields));

        const unauthRes = await postAdmin("/admin/store/zhixu-records", {
          ...zhixuFields,
          signature: zhixuSig,
        });
        expect(unauthRes.status).toBe(401);
        expect(await unauthRes.json()).toMatchObject({ error: "admin_auth_required" });

        const wrongTokenRes = await postAdmin(
          "/admin/store/zhixu-records",
          { ...zhixuFields, signature: zhixuSig },
          "wrong-token",
        );
        expect(wrongTokenRes.status).toBe(403);
        expect(await wrongTokenRes.json()).toMatchObject({ error: "admin_auth_forbidden" });

        const forgedRes = await postAdmin(
          "/admin/store/zhixu-records",
          { ...zhixuFields, signature: forgedSig },
          adminToken,
        );
        expect(forgedRes.status).toBe(400);
        expect(await forgedRes.json()).toMatchObject({ error: "registry_signature_invalid" });

        const invalidVersionRes = await postAdmin(
          "/admin/store/zhixu-records",
          { ...zhixuFields, version: 0, signature: zhixuSig },
          adminToken,
        );
        expect(invalidVersionRes.status).toBe(400);
        expect(await invalidVersionRes.json()).toMatchObject({ error: "registry_input_invalid" });

        const createdZhixuRes = await postAdmin(
          "/admin/store/zhixu-records",
          { ...zhixuFields, signature: zhixuSig },
          adminToken,
        );
        expect(createdZhixuRes.status).toBe(201);
        expect(
          decodeStoreAdminZhixuRecordResponse(await createdZhixuRes.json()).record.displayName,
        ).toBe("Admin Registered Plan");

        const conflictRes = await postAdmin(
          "/admin/store/zhixu-records",
          { ...zhixuFields, signature: zhixuSig },
          adminToken,
        );
        expect(conflictRes.status).toBe(409);
        expect(await conflictRes.json()).toMatchObject({
          error: "registry_entry_conflict",
          key: {
            chainId: CHAIN_ID,
            planId: PLAN_A,
            planHash: PLAN_HASH_A,
            registeredBy: pubAcct.address.toLowerCase(),
            version: 1,
          },
        });

        const kyzFields = {
          chainId: CHAIN_ID,
          planId: PLAN_A,
          planHash: PLAN_HASH_A,
          descriptorHash,
          version: 1,
          attesterName: "Admin KYZ Registrar",
          level: "tier-1",
          status: "attested" as const,
          attestedAt: FIXED_NOW().toISOString(),
          proofHash: b32("91"),
          attesterAccount: regAcct.address,
        };
        const createdKyzRes = await postAdmin(
          "/admin/store/zhixu-attestations",
          {
            ...kyzFields,
            signature: await regAcct.signTypedData(buildZhixuAttestationRecordTypedData(kyzFields)),
          },
          adminToken,
        );
        expect(createdKyzRes.status).toBe(201);
        expect(
          decodeStoreAdminZhixuAttestationRecordResponse(await createdKyzRes.json()).record
            .attesterName,
        ).toBe("Admin KYZ Registrar");

        const policyBody = await buildSignedPolicyBody({
          publisher: pubAcct,
          planId: PLAN_A,
          planHash: PLAN_HASH_A,
          version: 1,
          rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_TARGET] }],
        });
        const createdPolicyRes = await postAdmin(
          "/admin/store/visibility-policies",
          policyBody,
          adminToken,
        );
        expect(createdPolicyRes.status).toBe(201);
        expect(
          decodeStoreAdminVisibilityPolicyRecordResponse(await createdPolicyRes.json()).record
            .version,
        ).toBe(1);

        const profileFields = {
          chainId: CHAIN_ID,
          sid: SID_TARGET,
          version: 1,
          entityType: "organization" as const,
          displayName: "Admin Public Supplier",
          regions: ["CN"],
          categories: ["freight"],
          capabilities: ["deliver"],
          visibility: "public" as const,
          registeredBy: supAcct.address,
        };
        const createdProfileRes = await postAdmin(
          "/admin/store/supplier-profiles",
          {
            ...profileFields,
            signature: await supAcct.signTypedData(
              buildSupplierProfileRecordTypedData(profileFields),
            ),
          },
          adminToken,
        );
        expect(createdProfileRes.status).toBe(201);
        expect(
          decodeStoreAdminSupplierProfileRecordResponse(await createdProfileRes.json()).record
            .displayName,
        ).toBe("Admin Public Supplier");

        const kybFields = {
          chainId: CHAIN_ID,
          sid: SID_TARGET,
          version: 1,
          registrarName: "Admin KYB Registrar",
          level: "tier-2",
          status: "attested" as const,
          attestedAt: FIXED_NOW().toISOString(),
          proofHash: b32("95"),
          registrarAccount: regAcct.address,
        };
        const createdKybRes = await postAdmin(
          "/admin/store/supplier-kyb-attestations",
          {
            ...kybFields,
            signature: await regAcct.signTypedData(
              buildSupplierKybAttestationRecordTypedData(kybFields),
            ),
          },
          adminToken,
        );
        expect(createdKybRes.status).toBe(201);
        expect(
          decodeStoreAdminSupplierKybAttestationRecordResponse(await createdKybRes.json()).record
            .level,
        ).toBe("tier-2");

        const planReadRes = await fetch(`${securedUrl}/store/plans/${PLAN_A}`);
        expect(planReadRes.status).toBe(200);
        const decodedPlan = decodeStorePlanResponse(await planReadRes.json());
        expect(decodedPlan.plan.descriptor?.displayName).toBe("Admin Registered Plan");
        expect(decodedPlan.plan.attestations).toHaveLength(1);

        const supplierReadRes = await fetch(`${securedUrl}/store/suppliers/${SID_TARGET}`);
        expect(supplierReadRes.status).toBe(200);
        const decodedSupplier = decodeStoreSupplierResponse(await supplierReadRes.json());
        expect(decodedSupplier.supplier.profile?.displayName).toBe("Admin Public Supplier");
        expect(decodedSupplier.supplier.kybAttestations).toHaveLength(1);
      } finally {
        await new Promise<void>((resolveClose) => {
          securedServer.close(() => resolveClose());
        });
      }
    });
  });

  it("enforces fail-closed admin writes on non-loopback 0.0.0.0, 415 on text/plain POST, and ConfigError when stageViewDelegate lacks rpcUrl", async () => {
    const textPlainLocalRes = await fetch(`${baseUrl}/admin/store/zhixu-records`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({}),
    });
    expect(textPlainLocalRes.status).toBe(415);
    expect(await textPlainLocalRes.json()).toMatchObject({ error: "unsupported_media_type" });

    const missingCtRes = await fetch(`${baseUrl}/admin/store/zhixu-records`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(missingCtRes.status).toBe(415);
    expect(await missingCtRes.json()).toMatchObject({ error: "unsupported_media_type" });

    await withIsolatedRegistry({}, async ({ registry: isoRegistry }) => {
      const chainReadClient = makeChainReadStub({});

      await expect(
        startStoreApiServer({
          config: {
            runtimeEnvironment: "local",
            database: { registryUrl: testDatabaseUrl, migrationsAutoRun: false },
            chainRead: { baseUrl: "http://127.0.0.1:8787" },
            chain: { chainId: CHAIN_ID, stageViewDelegateEnabled: true },
            admin: { tokenHashes: [] },
            api: { host: "127.0.0.1", port: 0, corsAllowedOrigins: [] },
          },
          registry: isoRegistry,
          chainReadClient,
          logger: noopLogger,
          now: FIXED_NOW,
        }),
      ).rejects.toThrow(ConfigError);

      const nonLoopbackServer = await startStoreApiServer({
        config: {
          runtimeEnvironment: "local",
          database: { registryUrl: testDatabaseUrl, migrationsAutoRun: false },
          chainRead: { baseUrl: "http://127.0.0.1:8787" },
          chain: { chainId: CHAIN_ID, stageViewDelegateEnabled: false },
          admin: { tokenHashes: [] },
          api: { host: "0.0.0.0", port: 0, corsAllowedOrigins: [] },
        },
        registry: isoRegistry,
        chainReadClient,
        logger: noopLogger,
        now: FIXED_NOW,
      });

      try {
        const addr = nonLoopbackServer.address() as AddressInfo;
        const nonLoopbackUrl = `http://127.0.0.1:${addr.port}`;

        const res = await fetch(`${nonLoopbackUrl}/admin/store/zhixu-records`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        });
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: "admin_writes_disabled" });
      } finally {
        await new Promise<void>((resolveClose) => {
          nonLoopbackServer.close(() => resolveClose());
        });
      }
    });
  });

  it("persists anchorer via runAnchorKeeperCli, bounds polling results to O(1), and removes SIGINT/SIGTERM listeners on exit", async () => {
    const keeperPrivateKey = `0x${"22".repeat(32)}` as Hex;
    const expectedAnchorer = privateKeyToAccount(keeperPrivateKey).address.toLowerCase() as Address;
    const auditorAcct = privateKeyToAccount(generatePrivateKey());

    const rpcServer = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += String(chunk);
      });
      req.on("end", () => {
        const parsed = JSON.parse(raw) as { id?: unknown };
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? 1, result: "0x7a69" }));
      });
    });
    await new Promise<void>((resolve) => rpcServer.listen(0, "127.0.0.1", () => resolve()));

    try {
      const rpcAddr = rpcServer.address() as AddressInfo;
      const baseEnv = {
        ZHIXU_REGISTRY_DATABASE_URL: testDatabaseUrl,
        UVP_RPC_URL: `http://127.0.0.1:${rpcAddr.port}`,
        UVP_COMPLIANCE_ANCHOR_ADDRESS: ANCHOR_ADDR,
        ZHIXU_ANCHORER_PRIVATE_KEY: keeperPrivateKey,
        UVP_CHAIN_ID: String(CHAIN_ID),
      };

      await withIsolatedRegistry({}, async ({ registry: isoRegistry }) => {
        await recordSignedDisclosureReceipt(isoRegistry, {
          viewerAccount: auditorAcct,
          viewerSid: SID_VIEWER,
          targetSid: SID_TARGET,
          planId: PLAN_A,
          orderId: ORDER_ROOT,
          purpose: "keeper_cli_anchor",
          nonce: b32("e1"),
          disclosedHash: b32("aa"),
          salt: b32("bb"),
        });

        const beforeSigint = process.listenerCount("SIGINT");
        const beforeSigterm = process.listenerCount("SIGTERM");

        const anchoredOnceResults = await runAnchorKeeperCli({
          env: baseEnv,
          argv: ["--once"],
          logger: noopLogger,
          store: isoRegistry,
          anchorClient: {
            chainId: CHAIN_ID,
            anchorerAddress: expectedAnchorer,
            findAnchoredRootOnChain: async () => undefined,
            anchorRootOnChain: async () => b32("deadbeef"),
          },
        });
        expect(anchoredOnceResults).toHaveLength(2);
        expect(anchoredOnceResults[0]).toMatchObject({
          anchoredCount: 1,
          anchorer: expectedAnchorer,
          anchorTxHash: b32("deadbeef"),
        });
        expect(anchoredOnceResults[1]).toEqual({ anchoredCount: 0 });
        const persisted = await isoRegistry.listDisclosureReceiptsByTarget({
          chainId: CHAIN_ID,
          targetSid: SID_TARGET,
        });
        expect(persisted[0]?.anchorer).toBe(expectedAnchorer);
        expect(persisted[0]?.anchorTxHash).toBe(b32("deadbeef"));

        const onceResults = await runAnchorKeeperCli({
          env: baseEnv,
          argv: ["--once"],
          logger: noopLogger,
          store: isoRegistry,
        });
        expect(onceResults).toEqual([{ anchoredCount: 0 }]);
        expect(process.listenerCount("SIGINT")).toBe(beforeSigint);
        expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm);

        let tickCount = 0;
        const pollingResults = await runAnchorKeeperCli({
          env: baseEnv,
          argv: ["--interval-ms", "5"],
          logger: noopLogger,
          store: {
            listUnanchoredDisclosureReceipts: async (params) => {
              tickCount += 1;
              const rows = await isoRegistry.listUnanchoredDisclosureReceipts(params);
              if (tickCount >= 4) {
                process.emit("SIGTERM");
              }
              return rows;
            },
            markReceiptsAnchored: (params) => isoRegistry.markReceiptsAnchored(params),
          },
        });
        expect(tickCount).toBe(4);
        expect(pollingResults).toHaveLength(1);
        expect(pollingResults[0]).toEqual({ anchoredCount: 0 });
        expect(process.listenerCount("SIGINT")).toBe(beforeSigint);
        expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm);
      });
    } finally {
      await new Promise<void>((resolve) => rpcServer.close(() => resolve()));
    }
  });

  it("bisects unfiltered supplier KYB and plan KYZ batch queries on row limit and fails closed 503 when a single entity exceeds the cap", async () => {
    const sup1Acct = privateKeyToAccount(generatePrivateKey());
    const sup2Acct = privateKeyToAccount(generatePrivateKey());
    const sup3Acct = privateKeyToAccount(generatePrivateKey());
    const pubAcct = privateKeyToAccount(generatePrivateKey());
    const ca1Acct = privateKeyToAccount(generatePrivateKey());
    const ca2Acct = privateKeyToAccount(generatePrivateKey());
    const ca3Acct = privateKeyToAccount(generatePrivateKey());
    const ca4Acct = privateKeyToAccount(generatePrivateKey());
    const sid1 = b32("1001");
    const sid2 = b32("1002");
    const sid3 = b32("1003");
    const plan1 = b32("2001");
    const plan2 = b32("2002");
    const plan3 = b32("2003");
    const hash1 = b32("3001");
    const hash2 = b32("3002");
    const hash3 = b32("3003");
    const staleHash = b32("3999");

    await withIsolatedRegistry({}, async ({ registry: isoRegistry }) => {
      for (const [sid, acct, name] of [
        [sid1, sup1Acct, "Supplier 1"],
        [sid2, sup2Acct, "Supplier 2"],
        [sid3, sup3Acct, "Supplier 3"],
      ] as const) {
        await registerSignedProfile(isoRegistry, {
          account: acct,
          sid,
          visibility: "public",
          displayName: name,
        });
        await registerSignedKyb(isoRegistry, {
          registrar: ca1Acct,
          sid,
          proofHash: b32("a001"),
          registrarName: "CA 1",
        });
        await registerSignedKyb(isoRegistry, {
          registrar: ca2Acct,
          sid,
          proofHash: b32("a002"),
          registrarName: "CA 2",
        });
      }

      for (const [planId, planHash] of [
        [plan1, hash1],
        [plan2, hash2],
        [plan3, hash3],
      ] as const) {
        await registerSignedKyz(isoRegistry, {
          attester: ca1Acct,
          planId,
          planHash,
          descriptorHash: DESC_HASH_V1,
          attesterName: "CA 1",
          level: "gold",
          attestedAt: FIXED_NOW().toISOString(),
          proofHash: b32("b001"),
        });
        await registerSignedKyz(isoRegistry, {
          attester: ca2Acct,
          planId,
          planHash,
          descriptorHash: DESC_HASH_V1,
          attesterName: "CA 2",
          level: "silver",
          attestedAt: FIXED_NOW().toISOString(),
          proofHash: b32("b002"),
        });
      }
      for (const caAcct of [ca1Acct, ca2Acct, ca3Acct, ca4Acct]) {
        await registerSignedKyz(isoRegistry, {
          attester: caAcct,
          planId: plan1,
          planHash: staleHash,
          descriptorHash: DESC_HASH_V2,
          attesterName: "Stale Hash CA",
          level: "bronze",
          attestedAt: FIXED_NOW().toISOString(),
          proofHash: b32("b999"),
        });
      }

      const chainReadClient = makeChainReadStub({
        suppliers: [
          makeOnChainSupplier(sid1, sup1Acct.address),
          makeOnChainSupplier(sid2, sup2Acct.address),
          makeOnChainSupplier(sid3, sup3Acct.address),
        ],
        plans: [
          makeOnChainPlan({ planId: plan1, planHash: hash1, publisher: pubAcct.address }),
          makeOnChainPlan({ planId: plan2, planHash: hash2, publisher: pubAcct.address }),
          makeOnChainPlan({ planId: plan3, planHash: hash3, publisher: pubAcct.address }),
        ],
      });

      const router = createStoreApiRouter({
        registry: isoRegistry,
        chainReadClient,
        now: FIXED_NOW,
        maxUnfilteredAttestationBatchRows: 3,
      });

      const suppliersRes = await router.handle({
        method: "GET",
        pathname: "/store/suppliers",
      });
      expect(suppliersRes.status).toBe(200);
      const decodedSuppliers = decodeStoreSuppliersResponse(suppliersRes.body);
      expect(decodedSuppliers.suppliers).toHaveLength(3);
      for (const sid of [sid1, sid2, sid3]) {
        const entry = decodedSuppliers.suppliers.find((s) => s.sid === sid);
        expect(entry?.kybAttestations).toHaveLength(2);
      }

      const plansRes = await router.handle({
        method: "GET",
        pathname: "/store/plans",
      });
      expect(plansRes.status).toBe(200);
      const decodedPlans = decodeStorePlansResponse(plansRes.body);
      expect(decodedPlans.plans).toHaveLength(3);
      for (const planId of [plan1, plan2, plan3]) {
        const entry = decodedPlans.plans.find((p) => p.planId === planId);
        expect(entry?.attestations).toHaveLength(2);
      }

      await registerSignedKyb(isoRegistry, {
        registrar: ca3Acct,
        sid: sid2,
        proofHash: b32("a003"),
        registrarName: "CA 3",
      });

      const overLimitSuppliersRes = await router.handle({
        method: "GET",
        pathname: "/store/suppliers",
      });
      expect(overLimitSuppliersRes).toMatchObject({
        status: 503,
        body: {
          error: "registry_attestation_limit_exceeded",
          retryable: false,
        },
      });

      const overLimitSingleSupplierRes = await router.handle({
        method: "GET",
        pathname: `/store/suppliers/${sid2}`,
      });
      expect(overLimitSingleSupplierRes).toMatchObject({
        status: 503,
        body: {
          error: "registry_attestation_limit_exceeded",
          retryable: false,
        },
      });

      const filteredSupplierRes = await router.handle({
        method: "GET",
        pathname: `/store/suppliers/${sid2}`,
        query: { registrars: ca1Acct.address },
      });
      expect(filteredSupplierRes.status).toBe(200);
      expect(
        decodeStoreSupplierResponse(filteredSupplierRes.body).supplier.kybAttestations,
      ).toHaveLength(1);

      await registerSignedKyz(isoRegistry, {
        attester: ca3Acct,
        planId: plan2,
        planHash: hash2,
        descriptorHash: DESC_HASH_V1,
        attesterName: "CA 3",
        level: "bronze",
        attestedAt: FIXED_NOW().toISOString(),
        proofHash: b32("b003"),
      });

      const overLimitPlansRes = await router.handle({
        method: "GET",
        pathname: "/store/plans",
      });
      expect(overLimitPlansRes).toMatchObject({
        status: 503,
        body: {
          error: "registry_attestation_limit_exceeded",
          retryable: false,
        },
      });

      const overLimitSinglePlanRes = await router.handle({
        method: "GET",
        pathname: `/store/plans/${plan2}`,
      });
      expect(overLimitSinglePlanRes).toMatchObject({
        status: 503,
        body: {
          error: "registry_attestation_limit_exceeded",
          retryable: false,
        },
      });

      const filteredPlanRes = await router.handle({
        method: "GET",
        pathname: `/store/plans/${plan2}`,
        query: { attesters: ca1Acct.address },
      });
      expect(filteredPlanRes.status).toBe(200);
      expect(decodeStorePlanResponse(filteredPlanRes.body).plan.attestations).toHaveLength(1);
    });
  });
});
