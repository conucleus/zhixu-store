// Postgres integration tests for @zhixu-store/service: exercises real
// PostgresZhixuRegistryStore (#private fields, isolated schemas cleaned up via
// DROP SCHEMA CASCADE), HTTP server (startStoreApiServer), StoreReadClient,
// visibility policies, EIP-1271/non-active SID gates, disclosure receipts,
// batch Merkle anchor recovery, plan catalog security, and cross-dock proof packs.

import { randomBytes } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type {
  ChainIdentityState,
  ChainOnChainPlan,
  ChainOnChainSupplier,
  ChainOrderDockLink,
  ChainOrderProjection,
  ChainProvenance,
  ChainReadMeta,
} from "@uvp-eth/chain-read-contract";
import { onchainSignalId, onchainStageId } from "@uvp-eth/protocol-bindings";
import { ConfigError, noopLogger, type Address, type Hex } from "@uvp-eth/service-runtime";
import {
  ChainReadError,
  type ChainOnChainPlansQuery,
  type ChainReadClient,
  type ChainReadFreshnessOptions,
} from "@uvp-eth/uvp-client/chain-read";
import {
  StoreAdminError,
  createStoreAdminClient,
} from "@zhixu-store/client/store-admin";
import {
  StoreReadError,
  createStoreReadClient,
  verifyComplianceProofPack,
  verifyDisclosureReceiptInclusion,
  verifyZhixuAttestation,
  verifyZhixuDescriptorDocument,
} from "@zhixu-store/client/store-read";
import {
  COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
  UVP_DISCLOSURE_REQUEST_HEADER,
  ZHIXU_ADMIN_TOKEN_HEADER,
  ZHIXU_DESCRIPTOR_SCHEMA_VERSION,
  buildDisclosureRequestTypedData,
  buildSupplierKybAttestationRecordTypedData,
  buildSupplierProfileRecordTypedData,
  buildVisibilityPolicyRecordTypedData,
  buildZhixuAttestationRecordTypedData,
  buildZhixuRecordTypedData,
  computeDisclosureCommitment,
  computeKybAttestationUid,
  computeZhixuAttestationUid,
  computeZhixuDescriptorHash,
  decodeStoreComplianceProofPackResponse,
  decodeStoreDisclosureReceiptsResponse,
  decodeStorePlanResponse,
  decodeStorePlansResponse,
  decodeStoreSupplierResponse,
  decodeStoreSuppliersResponse,
  encodeDisclosureRequestHeader,
  type DisclosureScope,
  type ZhixuDescriptorDocument,
} from "@zhixu-store/contract";
import {
  PostgresZhixuRegistryStore,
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
const OWNER_ADDR = "0x0000000000000000000000000000000000000201" as Address;
const STRANGER_ADDR = "0x0000000000000000000000000000000000000909" as Address;

const b32 = (hex: string): Hex => `0x${hex.padStart(64, "0")}`;
const SID_VIEWER = b32("11");
const SID_TARGET = b32("22");
const SID_PUBLIC = b32("23");
const SID_UPSTREAM = b32("24");
const SID_SIBLING = b32("25");
const SID_PREV = b32("26");
const PLAN_A = b32("31");
const PLAN_B = b32("32");
const PLAN_UNWATCHED = b32("39");
const PLAN_HASH_A = b32("41");
const PLAN_HASH_B = b32("42");
const ORDER_ROOT = b32("51");
const ORDER_UPSTREAM = b32("52");
const ORDER_SIBLING = b32("53");
const ORDER_DOWNSTREAM = b32("54");
const STAGE_VIEWER = onchainStageId("buyer_auditor");
const STAGE_PRIVATE = onchainStageId("bonded_carrier");
const STAGE_PUBLIC = onchainStageId("customs_broker");
const STAGE_TARGET = b32("62");
const STAGE_TARGET_2 = b32("63");
const STAGE_UPSTREAM = b32("64");
const SOURCE_ID = b32("71");
const SIGNAL_ID = onchainSignalId("bonded_carrier.cargo_cleared");
const DKID_IN = b32("81");
const DKID_OUT = b32("82");
const DESC_HASH_V1 = b32("91");
const DESC_HASH_V2 = b32("92");

const publisherAcct = privateKeyToAccount(generatePrivateKey());
const registrarAcct = privateKeyToAccount(generatePrivateKey());
const viewerAcct = privateKeyToAccount(generatePrivateKey());
const privateSupplierAcct = privateKeyToAccount(generatePrivateKey());
const publicSupplierAcct = privateKeyToAccount(generatePrivateKey());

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

function makeIdentityState(
  overrides: Partial<ChainIdentityState> & { readonly suppliers: readonly ChainOnChainSupplier[] },
): ChainIdentityState {
  return {
    chainId: CHAIN_ID,
    eventCount: overrides.eventCount ?? overrides.suppliers.length + 1,
    registrars: {},
    registrarHistory: {},
    owners: { [REGISTRY_ADDR.toLowerCase()]: OWNER_ADDR },
    ownerHistory: { [REGISTRY_ADDR.toLowerCase()]: [{ blockNumber: "1", owner: OWNER_ADDR }] },
    attestationRevocations: {},
    disclosureCommitments: {},
    anchoredDisclosureRoots: {},
    ...overrides,
  };
}

function makeOnChainPlan(params: {
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly publisher: Address;
  readonly defaultBindings?: readonly { readonly stageId: Hex; readonly supplierId: Hex }[];
}): ChainOnChainPlan {
  const p = prov("5");
  return {
    chainId: CHAIN_ID,
    planId: params.planId,
    stateMachineAddress: SM_ADDR,
    planHash: params.planHash,
    hookCount: "1",
    publisher: params.publisher.toLowerCase() as Address,
    selectorBindings: [],
    signalCapabilities: [],
    supplierBindings: (params.defaultBindings ?? []).map((b) => ({
      stageId: b.stageId,
      supplierId: b.supplierId,
      kind: "default" as const,
    })),
    registeredAt: p,
    updatedAt: p,
    proof: eventProof("PlanCommitted", "5"),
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
  readonly incoming?: readonly ChainOrderDockLink[];
  readonly outgoing?: readonly ChainOrderDockLink[];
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
    ...(params.incoming || params.outgoing
      ? { dockLinks: { incoming: params.incoming ?? [], outgoing: params.outgoing ?? [] } }
      : {}),
    timeline: [],
    proof: [eventProof("OrderRegistered", block)],
    registeredAt: regProv,
    updatedAt: params.submitter ? prov(sigBlock) : regProv,
  };
}

function makeDockLink(params: {
  readonly linkId: Hex;
  readonly dkid: Hex;
  readonly fromPlanId: Hex;
  readonly fromOrderId: Hex;
  readonly toPlanId: Hex;
  readonly toOrderId: Hex;
  readonly blockNumber: string;
}): ChainOrderDockLink {
  return {
    ...params,
    toStageId: STAGE_TARGET,
    toConsent: OWNER_ADDR,
    linkedAt: prov(params.blockNumber),
    proof: eventProof("DockLinkBound", params.blockNumber),
  };
}

function makeChainReadStub(initial: {
  readonly identityState: ChainIdentityState;
  readonly plans?: readonly ChainOnChainPlan[];
  readonly orders?: readonly ChainOrderProjection[];
  readonly meta?: ChainReadMeta;
  readonly unwatchedPlanIds?: readonly Hex[];
  readonly maxScannedBlock?: bigint;
  readonly transportError?: boolean;
}) {
  let identityState = initial.identityState;
  const plans = initial.plans ?? [];
  const orders = initial.orders ?? [];
  const meta = initial.meta ?? FULL_META;
  const unwatched = new Set((initial.unwatchedPlanIds ?? []).map((id) => id.toLowerCase()));
  const watchedPlanIds = plans.map((p) => p.planId);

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
    setIdentityState(next: ChainIdentityState) {
      identityState = next;
    },
    async getIdentityState(options?: ChainReadFreshnessOptions) {
      guard(options?.minBlock);
      return { identityState, meta };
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
  };

  return client as unknown as ChainReadClient & {
    setIdentityState(next: ChainIdentityState): void;
  };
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
  },
) {
  const fields = {
    chainId: CHAIN_ID,
    sid: params.sid,
    version: 1,
    registrarName: "Gov KYB",
    level: "tier-2",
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
  const fields = {
    chainId: CHAIN_ID,
    planId: params.planId,
    planHash: params.planHash,
    version: params.version,
    rules: params.rules,
    registeredBy: params.publisher.address.toLowerCase() as Address,
  };
  return store.registerVisibilityPolicy({
    ...fields,
    signature: await params.publisher.signTypedData(buildVisibilityPolicyRecordTypedData(fields)),
  });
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
    attester: registrarAcct,
    planId: PLAN_A,
    planHash: PLAN_HASH_A,
    descriptorHash,
    attesterName: "Global KYZ Registrar",
    level: "tier-1",
    attestedAt: "2025-10-01T00:00:00Z",
    expiresAt: "2027-01-01T00:00:00Z",
    proofHash: b32("91"),
    proofUri: "ipfs://kyz-proof-1",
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
    registrar: registrarAcct,
    sid: SID_TARGET,
    proofHash: b32("92"),
  });
  await registerSignedPolicy(registry, {
    publisher: publisherAcct,
    planId: PLAN_A,
    planHash: PLAN_HASH_A,
    version: 1,
    rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_PRIVATE] }],
  });

  const registrarAddr = registrarAcct.address.toLowerCase() as Address;
  const httpChainRead = makeChainReadStub({
    identityState: makeIdentityState({
      eventCount: 5,
      suppliers: [
        makeOnChainSupplier(SID_VIEWER, viewerAcct.address, "active", "2"),
        makeOnChainSupplier(SID_TARGET, privateSupplierAcct.address, "active", "3"),
        makeOnChainSupplier(SID_PUBLIC, publicSupplierAcct.address, "active", "4"),
      ],
      registrars: { [registrarAddr]: true },
      registrarHistory: { [registrarAddr]: [{ blockNumber: "1", allowed: true }] },
      lastEvent: prov("42", REGISTRY_ADDR),
    }),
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
  it("serves /healthz, /store/plans, /store/suppliers, /store/compliance-proof-packs, and anchored /disclosure-receipts via StoreReadClient and offline verifiers", async () => {
    const healthRes = await fetch(`${baseUrl}/healthz`, {
      headers: { origin: "https://client.example.com" },
    });
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("access-control-allow-origin")).toBe("https://client.example.com");
    expect(healthRes.headers.get("access-control-allow-headers")).toContain(
      "x-uvp-disclosure-request",
    );

    const storeClient = createStoreReadClient({ baseUrl });

    const plans = await storeClient.listPlans({ region: "EU", attestedOnly: true });
    expect(plans).toHaveLength(1);
    const plan = await storeClient.getPlan(PLAN_A);
    expect(plan?.descriptor?.displayName).toBe("Cold-Chain Customs Order");
    expect(plan?.attestations).toHaveLength(1);

    expect(
      verifyZhixuDescriptorDocument(descriptorRaw, plan!.descriptor!.descriptorHash!).valid,
    ).toBe(true);
    const attVerify = await verifyZhixuAttestation({
      chainId: CHAIN_ID,
      planId: PLAN_A,
      planHash: PLAN_HASH_A,
      attestation: plan!.attestations[0]!,
      currentDescriptorHash: plan!.descriptor!.descriptorHash!,
    });
    expect(attVerify.valid).toBe(true);

    const anonSuppliers = await storeClient.listSuppliers({ activeOnly: true });
    expect(anonSuppliers.find((s) => s.sid === SID_PUBLIC)?.profile?.displayName).toBe(
      "Public Customs Broker",
    );
    expect(anonSuppliers.find((s) => s.sid === SID_TARGET)?.profile).toBeUndefined();

    const anonSingle = await storeClient.getSupplier(SID_TARGET);
    expect(anonSingle?.profile).toBeUndefined();
    expect(anonSingle?.kybAttestations).toEqual([]);

    const missingRes = await fetch(`${baseUrl}/store/suppliers/${b32("ff")}`);
    expect(missingRes.status).toBe(404);
    expect(await missingRes.json()).toMatchObject({ error: "chain_supplier_not_found" });

    const rawPublicRes = await fetch(`${baseUrl}/store/suppliers/${SID_PUBLIC}`);
    expect(rawPublicRes.status).toBe(200);
    expect(rawPublicRes.headers.get("x-uvp-scanned-block")).toBe("42");

    const profileToken = {
      chainId: CHAIN_ID,
      viewer: viewerAcct.address,
      targetSid: SID_TARGET,
      planId: PLAN_A,
      orderId: ORDER_ROOT,
      scope: "profile" as const,
      purpose: "audit supplier",
      nonce: b32("a1"),
      issuedAt: FIXED_NOW_SEC - 10,
      expiresAt: FIXED_NOW_SEC + 300,
    };
    const profileSig = await viewerAcct.signTypedData(buildDisclosureRequestTypedData(profileToken));
    const supplierWithReceipt = await storeClient.getSupplierWithReceipt(SID_TARGET, {
      planId: PLAN_A,
      orderId: ORDER_ROOT,
      disclosureRequest: { ...profileToken, signature: profileSig },
    });
    expect(supplierWithReceipt?.supplier.profile?.displayName).toBe("Bonded Private Carrier");
    expect(supplierWithReceipt?.supplier.kybAttestations).toHaveLength(1);
    expect(supplierWithReceipt?.disclosureReceipt?.viewerSid).toBe(SID_VIEWER);
    expect(supplierWithReceipt?.disclosureReceipt?.policyVersion).toBe(1);

    await expect(
      storeClient.getSupplierWithReceipt(SID_TARGET, {
        planId: PLAN_A,
        orderId: ORDER_ROOT,
        disclosureRequest: { ...profileToken, signature: profileSig },
      }),
    ).rejects.toMatchObject({
      name: "StoreReadError",
      status: 409,
      serverErrorCode: "disclosure_nonce_replayed",
    });

    const packToken = {
      chainId: CHAIN_ID,
      viewer: viewerAcct.address,
      planId: PLAN_A,
      orderId: ORDER_ROOT,
      scope: "proof_pack" as const,
      purpose: "export compliance pack",
      nonce: b32("a2"),
      issuedAt: FIXED_NOW_SEC - 10,
      expiresAt: FIXED_NOW_SEC + 300,
    };
    const packSig = await viewerAcct.signTypedData(buildDisclosureRequestTypedData(packToken));
    const proofPack = await storeClient.getComplianceProofPack(PLAN_A, ORDER_ROOT, {
      disclosureRequest: { ...packToken, signature: packSig },
    });
    expect(proofPack?.disclosureReceipt?.disclosedSids).toEqual([SID_TARGET]);
    const packVerified = await verifyComplianceProofPack(proofPack!);
    expect(packVerified.valid).toBe(true);
    expect(packVerified.errors).toEqual([]);

    const anchorResult = await runDisclosureAnchorBatch({
      chainId: CHAIN_ID,
      store: registry,
      anchorRootOnChain: async () => b32("cafe"),
    });
    expect(anchorResult.anchoredCount).toBe(2);

    const nonSelfToken = {
      chainId: CHAIN_ID,
      viewer: viewerAcct.address,
      targetSid: SID_TARGET,
      scope: "disclosure_receipts" as const,
      purpose: "inspect someone else",
      nonce: b32("a30"),
      issuedAt: FIXED_NOW_SEC - 10,
      expiresAt: FIXED_NOW_SEC + 300,
    };
    const nonSelfSig = await viewerAcct.signTypedData(buildDisclosureRequestTypedData(nonSelfToken));
    await expect(
      storeClient.listDisclosureReceipts(SID_TARGET, {
        disclosureRequest: { ...nonSelfToken, signature: nonSelfSig },
      }),
    ).rejects.toMatchObject({
      name: "StoreReadError",
      status: 403,
      serverErrorCode: "disclosure_receipts_forbidden",
    });

    const receiptsToken = {
      chainId: CHAIN_ID,
      viewer: privateSupplierAcct.address,
      targetSid: SID_TARGET,
      scope: "disclosure_receipts" as const,
      purpose: "inspect own ledger",
      nonce: b32("a3"),
      issuedAt: FIXED_NOW_SEC - 10,
      expiresAt: FIXED_NOW_SEC + 300,
    };
    const receiptsSig = await privateSupplierAcct.signTypedData(
      buildDisclosureRequestTypedData(receiptsToken),
    );
    const receipts = await storeClient.listDisclosureReceipts(SID_TARGET, {
      disclosureRequest: { ...receiptsToken, signature: receiptsSig },
    });
    expect(receipts).toHaveLength(2);
    for (const receipt of receipts) {
      expect(receipt.anchorRoot).toBe(anchorResult.anchorRoot);
      expect((await verifyDisclosureReceiptInclusion(receipt)).valid).toBe(true);
    }

    await expect(storeClient.getPlan(PLAN_UNWATCHED)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof StoreReadError &&
        err.code === "plan_not_watched" &&
        err.planId === PLAN_UNWATCHED,
    );

    await expect(storeClient.listPlans({ minBlock: 100 })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof StoreReadError &&
        err.code === "behind_min_block" &&
        err.scannedThroughBlock === "42" &&
        err.requiredBlock === "100",
    );
  });
});

describe("zhixu-store-service Postgres security, policy, anchor, and compliance invariants", () => {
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
          identityState: makeIdentityState({
            suppliers: [
              makeOnChainSupplier(SID_VIEWER, vAcct.address),
              makeOnChainSupplier(SID_TARGET, tAcct.address),
            ],
          }),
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

  it("supports EIP-1271 only for registered SIDs, stageViewDelegateChecker, cross-dock visibility rules, and closes profile-filter oracle", async () => {
    const pubAAcct = privateKeyToAccount(generatePrivateKey());
    const pubBAcct = privateKeyToAccount(generatePrivateKey());
    const delegateViewerAcct = privateKeyToAccount(generatePrivateKey());
    const stageContractAcct = "0x000000000000000000000000000000000000cafe" as Address;
    const targetAcct = privateKeyToAccount(generatePrivateKey());
    const upstreamAcct = privateKeyToAccount(generatePrivateKey());
    const prevAcct = privateKeyToAccount(generatePrivateKey());

    const eip1271Calls: Address[] = [];
    const eip1271Verifier: Eip1271SignatureVerifier = async ({ account }) => {
      eip1271Calls.push(account);
      return account.toLowerCase() === delegateViewerAcct.address.toLowerCase();
    };

    await withIsolatedRegistry({ eip1271Verifier }, async ({ registry: isoRegistry }) => {
      await registerSignedProfile(isoRegistry, {
        account: targetAcct,
        sid: SID_TARGET,
        visibility: "private",
        displayName: "Secret Target",
        regions: ["CN"],
      });
      await registerSignedProfile(isoRegistry, {
        account: upstreamAcct,
        sid: SID_UPSTREAM,
        visibility: "private",
        displayName: "Secret Upstream",
        regions: ["EU"],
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
          {
            viewerStageId: STAGE_VIEWER,
            targetStageIds: [STAGE_UPSTREAM],
            viaDockId: DKID_IN,
            dockDirection: "incoming",
          },
        ],
      });

      const identityState = makeIdentityState({
        suppliers: [
          makeOnChainSupplier(SID_VIEWER, delegateViewerAcct.address),
          makeOnChainSupplier(SID_TARGET, targetAcct.address),
          makeOnChainSupplier(SID_PUBLIC, stageContractAcct),
          makeOnChainSupplier(SID_UPSTREAM, upstreamAcct.address),
          makeOnChainSupplier(SID_PREV, prevAcct.address),
        ],
      });
      const incomingLink = makeDockLink({
        linkId: b32("d1"),
        dkid: DKID_IN,
        fromPlanId: PLAN_B,
        fromOrderId: ORDER_UPSTREAM,
        toPlanId: PLAN_A,
        toOrderId: ORDER_ROOT,
        blockNumber: "7",
      });
      const chainReadClient = makeChainReadStub({
        identityState,
        plans: [
          makeOnChainPlan({ planId: PLAN_A, planHash: PLAN_HASH_A, publisher: pubAAcct.address }),
          makeOnChainPlan({
            planId: PLAN_B,
            planHash: PLAN_HASH_B,
            publisher: pubBAcct.address,
            defaultBindings: [{ stageId: STAGE_UPSTREAM, supplierId: SID_UPSTREAM }],
          }),
        ],
        orders: [
          makeOrder({
            planId: PLAN_A,
            planHash: PLAN_HASH_A,
            orderId: ORDER_ROOT,
            assignments: [
              { stageId: STAGE_VIEWER, supplierId: SID_PUBLIC, supplierAccount: stageContractAcct },
              {
                stageId: STAGE_TARGET,
                supplierId: SID_TARGET,
                supplierAccount: targetAcct.address,
                previousSupplierId: SID_PREV,
              },
            ],
            incoming: [incomingLink],
          }),
          makeOrder({
            planId: PLAN_B,
            planHash: PLAN_HASH_B,
            orderId: ORDER_UPSTREAM,
            outgoing: [incomingLink],
          }),
        ],
      });
      const router = createStoreApiRouter({
        registry: isoRegistry,
        chainReadClient,
        eip1271Verifier,
        stageViewDelegateChecker: async ({ contractAddress, viewerSid }) =>
          contractAddress.toLowerCase() === stageContractAcct.toLowerCase() &&
          viewerSid.toLowerCase() === SID_VIEWER.toLowerCase(),
        now: FIXED_NOW,
      });

      const unregisteredHeader = encodeDisclosureRequestHeader({
        chainId: CHAIN_ID,
        viewer: STRANGER_ADDR,
        targetSid: SID_UPSTREAM,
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
        pathname: `/store/suppliers/${SID_UPSTREAM}`,
        query: { planId: PLAN_A, orderId: ORDER_ROOT },
        headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: unregisteredHeader },
      });
      expect(unregisteredRes).toMatchObject({
        status: 401,
        body: { error: "invalid_disclosure_request" },
      });
      expect(eip1271Calls).toEqual([]);

      const smartAccountHeader = encodeDisclosureRequestHeader({
        chainId: CHAIN_ID,
        viewer: delegateViewerAcct.address,
        targetSid: SID_UPSTREAM,
        planId: PLAN_A,
        orderId: ORDER_ROOT,
        scope: "profile",
        purpose: "cross dock check",
        nonce: b32("202"),
        issuedAt: FIXED_NOW_SEC - 5,
        expiresAt: FIXED_NOW_SEC + 60,
        signature: `0x${"ab".repeat(32)}`,
      });
      const crossDockRes = await router.handle({
        method: "GET",
        pathname: `/store/suppliers/${SID_UPSTREAM}`,
        query: { planId: PLAN_A, orderId: ORDER_ROOT },
        headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: smartAccountHeader },
      });
      expect(crossDockRes.status).toBe(200);
      expect(eip1271Calls).toEqual([delegateViewerAcct.address.toLowerCase()]);
      expect(decodeStoreSupplierResponse(crossDockRes.body).supplier.profile?.displayName).toBe(
        "Secret Upstream",
      );
      const storedReceipts = await isoRegistry.listDisclosureReceiptsByTarget({
        chainId: CHAIN_ID,
        targetSid: SID_UPSTREAM,
      });
      expect(storedReceipts).toHaveLength(1);
      expect(storedReceipts[0]?.nonce).toBe(b32("202"));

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
      chainReadClient.setIdentityState({
        ...identityState,
        disclosureCommitments: {
          [`${delegateViewerAcct.address.toLowerCase()}:${commitment}`]: {
            committer: delegateViewerAcct.address.toLowerCase() as Address,
            blindedReceiptHash: commitment,
            committedAt: FIXED_NOW_SEC,
            transactionHash: b32("cc"),
            blockNumber: "19",
          },
        },
      });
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
    });
  });

  it("blocks EIP-1271 and third-party private disclosure for non-active SIDs while letting suspended/revoked suppliers read their own disclosure receipts via EOA", async () => {
    const pubAcct = privateKeyToAccount(generatePrivateKey());
    const vAcct = privateKeyToAccount(generatePrivateKey());
    const tAcct = privateKeyToAccount(generatePrivateKey());
    const priorAuditorAcct = privateKeyToAccount(generatePrivateKey());

    await withIsolatedRegistry({}, async ({ registry: isoRegistry }) => {
      await registerSignedProfile(isoRegistry, {
        account: tAcct,
        sid: SID_TARGET,
        visibility: "private",
        displayName: "Private Target",
      });
      await registerSignedPolicy(isoRegistry, {
        publisher: pubAcct,
        planId: PLAN_A,
        planHash: PLAN_HASH_A,
        version: 1,
        rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_TARGET] }],
      });
      await recordSignedDisclosureReceipt(isoRegistry, {
        viewerAccount: priorAuditorAcct,
        viewerSid: SID_VIEWER,
        targetSid: SID_TARGET,
        planId: PLAN_A,
        orderId: ORDER_ROOT,
        purpose: "prior_audit",
        nonce: b32("f1"),
        disclosedHash: b32("aa"),
        salt: b32("bb"),
      });

      const eip1271Calls: Address[] = [];
      const delegateCalls: Hex[] = [];
      const router = createStoreApiRouter({
        registry: isoRegistry,
        chainReadClient: makeChainReadStub({
          identityState: makeIdentityState({
            suppliers: [
              makeOnChainSupplier(SID_VIEWER, vAcct.address, "suspended"),
              makeOnChainSupplier(SID_TARGET, tAcct.address, "revoked"),
            ],
          }),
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
        eip1271Verifier: async ({ account }) => {
          eip1271Calls.push(account);
          return true;
        },
        stageViewDelegateChecker: async ({ viewerSid }) => {
          delegateCalls.push(viewerSid);
          return true;
        },
        now: FIXED_NOW,
      });

      const suspendedContractHeader = encodeDisclosureRequestHeader({
        chainId: CHAIN_ID,
        viewer: vAcct.address,
        targetSid: SID_TARGET,
        planId: PLAN_A,
        orderId: ORDER_ROOT,
        scope: "profile",
        purpose: "suspended contract probe",
        nonce: b32("f2"),
        issuedAt: FIXED_NOW_SEC - 5,
        expiresAt: FIXED_NOW_SEC + 60,
        signature: `0x${"ab".repeat(32)}`,
      });
      const contractRes = await router.handle({
        method: "GET",
        pathname: `/store/suppliers/${SID_TARGET}`,
        query: { planId: PLAN_A, orderId: ORDER_ROOT },
        headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: suspendedContractHeader },
      });
      expect(contractRes).toMatchObject({
        status: 401,
        body: { error: "invalid_disclosure_request" },
      });
      expect(eip1271Calls).toEqual([]);

      const suspendedEoaHeader = await signDisclosureHeader({
        account: vAcct,
        targetSid: SID_TARGET,
        planId: PLAN_A,
        orderId: ORDER_ROOT,
        scope: "profile",
        nonce: b32("f3"),
      });
      const profileRes = await router.handle({
        method: "GET",
        pathname: `/store/suppliers/${SID_TARGET}`,
        query: { planId: PLAN_A, orderId: ORDER_ROOT },
        headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: suspendedEoaHeader },
      });
      expect(profileRes.status).toBe(200);
      expect(decodeStoreSupplierResponse(profileRes.body).supplier.profile).toBeUndefined();
      expect(delegateCalls).toEqual([]);

      const revokedSelfReceiptsHeader = await signDisclosureHeader({
        account: tAcct,
        targetSid: SID_TARGET,
        scope: "disclosure_receipts",
        nonce: b32("f4"),
      });
      const selfReceiptsRes = await router.handle({
        method: "GET",
        pathname: `/store/suppliers/${SID_TARGET}/disclosure-receipts`,
        headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: revokedSelfReceiptsHeader },
      });
      expect(selfReceiptsRes.status).toBe(200);
      expect(decodeStoreDisclosureReceiptsResponse(selfReceiptsRes.body).receipts).toHaveLength(1);
    });
  });

  it("recovers runDisclosureAnchorBatch only when on-chain anchoredAt > 0 and never fabricates ZERO_BYTES32 anchorTxHash", async () => {
    const auditorAcct = privateKeyToAccount(generatePrivateKey());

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
      expect(revertRecoverRes.anchorRoot).toMatch(/^0x[0-9a-f]{64}$/);
      expect(revertRecoverRes.anchorTxHash).toBeUndefined();
      expect(await isoRegistry.listUnanchoredDisclosureReceipts({ chainId: CHAIN_ID })).toEqual([]);
      const targetReceipts = await isoRegistry.listDisclosureReceiptsByTarget({
        chainId: CHAIN_ID,
        targetSid: SID_TARGET,
      });
      const recovered = targetReceipts.find((r) => r.nonce === b32("c2"));
      expect(recovered?.anchorRoot).toBe(revertRecoverRes.anchorRoot);
      expect(recovered?.anchorTxHash).toBeUndefined();
    });
  });

  it("prevents stranger descriptor hijacking, tracks descriptorMatchesCurrent, separates registrar vs explicit attesters, reflects on-chain revocations, filters attestedOnly with asOf, and redacts transport errors", async () => {
    const pubAAcct = privateKeyToAccount(generatePrivateKey());
    const pubBAcct = privateKeyToAccount(generatePrivateKey());
    const strangerAcct = privateKeyToAccount(generatePrivateKey());
    const regAcct = privateKeyToAccount(generatePrivateKey());
    const externalAttesterAcct = privateKeyToAccount(generatePrivateKey());
    const registrar = regAcct.address.toLowerCase() as Address;
    const externalAttester = externalAttesterAcct.address.toLowerCase() as Address;
    const proofHashA = b32("91");
    const proofHashB = b32("92");
    const revokedUid = computeZhixuAttestationUid({
      chainId: CHAIN_ID,
      planId: PLAN_B,
      planHash: PLAN_HASH_B,
      descriptorHash: DESC_HASH_V1,
      attesterAccount: registrar,
      version: 1,
      proofHash: proofHashB,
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
        attester: regAcct,
        planId: PLAN_A,
        planHash: PLAN_HASH_A,
        descriptorHash: DESC_HASH_V1,
        attesterName: "Reg 1",
        level: "gold",
        attestedAt: "2025-10-01T00:00:00Z",
        expiresAt: "2025-10-08T00:00:00Z",
        proofHash: proofHashA,
      });
      await registerSignedKyz(isoRegistry, {
        attester: externalAttesterAcct,
        planId: PLAN_A,
        planHash: PLAN_HASH_A,
        descriptorHash: DESC_HASH_V2,
        attesterName: "External Audit",
        level: "silver",
        attestedAt: "2025-10-01T00:00:00Z",
        proofHash: proofHashA,
      });
      await registerSignedKyz(isoRegistry, {
        attester: regAcct,
        planId: PLAN_B,
        planHash: PLAN_HASH_B,
        descriptorHash: DESC_HASH_V1,
        attesterName: "Reg 1",
        level: "gold",
        attestedAt: "2025-10-01T00:00:00Z",
        proofHash: proofHashB,
      });

      const identityState = makeIdentityState({
        eventCount: 3,
        suppliers: [],
        registrars: { [registrar]: true },
        registrarHistory: { [registrar]: [{ blockNumber: "1", allowed: true }] },
        owners: {},
        ownerHistory: {},
        attestationRevocations: { [`${registrar}:${revokedUid}`]: 1_760_000_050 },
      });
      const router = createStoreApiRouter({
        registry: isoRegistry,
        chainReadClient: makeChainReadStub({
          identityState,
          plans: [
            makeOnChainPlan({ planId: PLAN_A, planHash: PLAN_HASH_A, publisher: pubAAcct.address }),
            makeOnChainPlan({ planId: PLAN_B, planHash: PLAN_HASH_B, publisher: pubBAcct.address }),
          ],
        }),
        now: FIXED_NOW,
      });

      const planARes = await router.handle({ method: "GET", pathname: `/store/plans/${PLAN_A}` });
      expect(planARes.status).toBe(200);
      const decodedA = decodeStorePlanResponse(planARes.body);
      expect(decodedA.plan.descriptor?.displayName).toBe("Official Trade Plan v2");
      expect(decodedA.plan.attestations).toHaveLength(1);
      expect(decodedA.plan.attestations[0]).toMatchObject({
        attesterAccount: registrar,
        isOnChainRegistrar: true,
        descriptorHash: DESC_HASH_V1,
        descriptorMatchesCurrent: false,
      });

      const explicitRes = await router.handle({
        method: "GET",
        pathname: `/store/plans/${PLAN_A}`,
        query: { attesters: externalAttester },
      });
      expect(decodeStorePlanResponse(explicitRes.body).plan.attestations[0]).toMatchObject({
        attesterAccount: externalAttester,
        isOnChainRegistrar: false,
        descriptorMatchesCurrent: true,
      });

      const planBRes = await router.handle({ method: "GET", pathname: `/store/plans/${PLAN_B}` });
      expect(decodeStorePlanResponse(planBRes.body).plan.attestations[0]).toMatchObject({
        attestationUid: revokedUid,
        status: "revoked",
        onChainRevokedAt: "1760000050",
      });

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
        chainReadClient: makeChainReadStub({ identityState, transportError: true }),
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

  it("runs unidirectional cross-dock BFS without sibling leaks, reflects historical registrar/revocation, and passes offline verifyComplianceProofPack", async () => {
    const pubAAcct = privateKeyToAccount(generatePrivateKey());
    const pubBAcct = privateKeyToAccount(generatePrivateKey());
    const vAcct = privateKeyToAccount(generatePrivateKey());
    const targetAcct = privateKeyToAccount(generatePrivateKey());
    const upstreamAcct = privateKeyToAccount(generatePrivateKey());
    const siblingAcct = privateKeyToAccount(generatePrivateKey());
    const regAcct = privateKeyToAccount(generatePrivateKey());
    const registrarAddr = regAcct.address.toLowerCase() as Address;
    const proofHash = b32("bb");
    const kybUid = computeKybAttestationUid({
      chainId: CHAIN_ID,
      sid: SID_TARGET,
      registrarAccount: registrarAddr,
      version: 1,
      proofHash,
    });
    const nonce = b32("501");
    const commitment = computeDisclosureCommitment({
      chainId: CHAIN_ID,
      viewer: vAcct.address,
      planId: PLAN_A,
      orderId: ORDER_ROOT,
      scope: "proof_pack",
      purpose: "compliance_audit",
      nonce,
    });

    await withIsolatedRegistry({}, async ({ registry: isoRegistry }) => {
      await registerSignedProfile(isoRegistry, {
        account: targetAcct,
        sid: SID_TARGET,
        visibility: "private",
        displayName: "High-Sensitivity Supplier",
      });
      await registerSignedKyb(isoRegistry, {
        registrar: regAcct,
        sid: SID_TARGET,
        proofHash,
      });
      await registerSignedPolicy(isoRegistry, {
        publisher: pubAAcct,
        planId: PLAN_A,
        planHash: PLAN_HASH_A,
        version: 1,
        rules: [
          {
            viewerStageId: STAGE_VIEWER,
            targetStageIds: [STAGE_TARGET],
            requireOnChainCommitment: true,
          },
        ],
      });

      const baseIdentity = makeIdentityState({
        eventCount: 7,
        suppliers: [
          makeOnChainSupplier(SID_VIEWER, vAcct.address),
          makeOnChainSupplier(SID_TARGET, targetAcct.address),
          makeOnChainSupplier(SID_UPSTREAM, upstreamAcct.address),
          makeOnChainSupplier(SID_SIBLING, siblingAcct.address),
        ],
        registrars: { [registrarAddr]: false },
        registrarHistory: {
          [registrarAddr]: [
            { blockNumber: "2", allowed: true },
            { blockNumber: "9", allowed: false },
          ],
        },
        attestationRevocations: { [`${registrarAddr}:${kybUid}`]: 1_760_000_050 },
      });

      const linkUpToRoot = makeDockLink({
        linkId: b32("e1"),
        dkid: DKID_IN,
        fromPlanId: PLAN_B,
        fromOrderId: ORDER_UPSTREAM,
        toPlanId: PLAN_A,
        toOrderId: ORDER_ROOT,
        blockNumber: "7",
      });
      const linkUpToSibling = makeDockLink({
        linkId: b32("e2"),
        dkid: DKID_IN,
        fromPlanId: PLAN_B,
        fromOrderId: ORDER_UPSTREAM,
        toPlanId: PLAN_A,
        toOrderId: ORDER_SIBLING,
        blockNumber: "8",
      });
      const linkRootToDown = makeDockLink({
        linkId: b32("e3"),
        dkid: DKID_OUT,
        fromPlanId: PLAN_A,
        fromOrderId: ORDER_ROOT,
        toPlanId: PLAN_B,
        toOrderId: ORDER_DOWNSTREAM,
        blockNumber: "9",
      });
      const linkDownToRoot = makeDockLink({
        linkId: b32("e4"),
        dkid: DKID_OUT,
        fromPlanId: PLAN_B,
        fromOrderId: ORDER_DOWNSTREAM,
        toPlanId: PLAN_A,
        toOrderId: ORDER_ROOT,
        blockNumber: "10",
      });

      const chainReadClient = makeChainReadStub({
        identityState: baseIdentity,
        plans: [
          makeOnChainPlan({ planId: PLAN_A, planHash: PLAN_HASH_A, publisher: pubAAcct.address }),
          makeOnChainPlan({ planId: PLAN_B, planHash: PLAN_HASH_B, publisher: pubBAcct.address }),
        ],
        orders: [
          makeOrder({
            planId: PLAN_A,
            planHash: PLAN_HASH_A,
            orderId: ORDER_ROOT,
            assignments: [
              { stageId: STAGE_VIEWER, supplierId: SID_VIEWER, supplierAccount: vAcct.address },
              { stageId: STAGE_TARGET, supplierId: SID_TARGET, supplierAccount: targetAcct.address },
            ],
            incoming: [linkUpToRoot, linkDownToRoot],
            outgoing: [linkRootToDown],
            submitter: targetAcct.address,
          }),
          makeOrder({
            planId: PLAN_B,
            planHash: PLAN_HASH_B,
            orderId: ORDER_UPSTREAM,
            blockNumber: "5",
            assignments: [
              {
                stageId: STAGE_UPSTREAM,
                supplierId: SID_UPSTREAM,
                supplierAccount: upstreamAcct.address,
              },
            ],
            outgoing: [linkUpToRoot, linkUpToSibling],
          }),
          makeOrder({
            planId: PLAN_A,
            planHash: PLAN_HASH_A,
            orderId: ORDER_SIBLING,
            assignments: [
              {
                stageId: STAGE_TARGET_2,
                supplierId: SID_SIBLING,
                supplierAccount: siblingAcct.address,
              },
            ],
            incoming: [linkUpToSibling],
          }),
          makeOrder({
            planId: PLAN_B,
            planHash: PLAN_HASH_B,
            orderId: ORDER_DOWNSTREAM,
            incoming: [linkRootToDown],
            outgoing: [linkDownToRoot],
          }),
        ],
      });
      const router = createStoreApiRouter({
        registry: isoRegistry,
        chainReadClient,
        now: FIXED_NOW,
      });

      const header = await signDisclosureHeader({
        account: vAcct,
        planId: PLAN_A,
        orderId: ORDER_ROOT,
        scope: "proof_pack",
        nonce,
      });

      const blocked = await router.handle({
        method: "GET",
        pathname: `/store/compliance-proof-packs/${PLAN_A}/${ORDER_ROOT}`,
        headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: header },
      });
      expect(blocked).toMatchObject({
        status: 403,
        body: { error: "onchain_disclosure_commitment_required", commitment },
      });

      chainReadClient.setIdentityState({
        ...baseIdentity,
        disclosureCommitments: {
          [`${vAcct.address.toLowerCase()}:${commitment}`]: {
            committer: vAcct.address.toLowerCase() as Address,
            blindedReceiptHash: commitment,
            committedAt: FIXED_NOW_SEC,
            transactionHash: b32("77"),
            blockNumber: "20",
          },
        },
      });
      const allowed = await router.handle({
        method: "GET",
        pathname: `/store/compliance-proof-packs/${PLAN_A}/${ORDER_ROOT}`,
        headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: header },
      });
      expect(allowed.status).toBe(200);
      const { proofPack } = decodeStoreComplianceProofPackResponse(allowed.body);
      expect(proofPack.schemaVersion).toBe(COMPLIANCE_PROOF_PACK_SCHEMA_VERSION);
      expect(proofPack.orders.map((o) => o.orderId)).toEqual([
        ORDER_ROOT,
        ORDER_UPSTREAM,
        ORDER_DOWNSTREAM,
      ]);
      expect(proofPack.orders.some((o) => o.orderId === ORDER_SIBLING)).toBe(false);

      const targetParticipant = proofPack.participants.find((p) => p.sid === SID_TARGET);
      expect(targetParticipant?.kybAttestations[0]).toMatchObject({
        status: "revoked",
        onChainRevokedAt: "1760000050",
        authorizedAtEvent: true,
        registrarAuthorized: false,
      });

      const verified = await verifyComplianceProofPack(proofPack);
      expect(verified.valid).toBe(true);
      expect(verified.errors).toEqual([]);
    });
  });

  it("blocks suspended/revoked contract stage suppliers from delegating disclosure and uses authoritative identityState account", async () => {
    const pubAcct = privateKeyToAccount(generatePrivateKey());
    const activeViewerAcct = privateKeyToAccount(generatePrivateKey());
    const targetAcct = privateKeyToAccount(generatePrivateKey());
    const authoritativeContractAddr = "0x000000000000000000000000000000000000babe" as Address;
    const spoofedAssignmentAddr = "0x000000000000000000000000000000000000dead" as Address;

    await withIsolatedRegistry({}, async ({ registry: isoRegistry }) => {
      await registerSignedProfile(isoRegistry, {
        account: targetAcct,
        sid: SID_TARGET,
        visibility: "private",
        displayName: "Delegated Private Target",
      });
      await registerSignedPolicy(isoRegistry, {
        publisher: pubAcct,
        planId: PLAN_A,
        planHash: PLAN_HASH_A,
        version: 1,
        rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_TARGET] }],
      });

      const delegateCalls: Address[] = [];
      const chainReadClient = makeChainReadStub({
        identityState: makeIdentityState({
          suppliers: [
            makeOnChainSupplier(SID_VIEWER, activeViewerAcct.address, "active"),
            makeOnChainSupplier(SID_PUBLIC, authoritativeContractAddr, "suspended"),
            makeOnChainSupplier(SID_TARGET, targetAcct.address, "active"),
          ],
        }),
        plans: [makeOnChainPlan({ planId: PLAN_A, planHash: PLAN_HASH_A, publisher: pubAcct.address })],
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
              },
            ],
          }),
        ],
      });

      const router = createStoreApiRouter({
        registry: isoRegistry,
        chainReadClient,
        stageViewDelegateChecker: async ({ contractAddress }) => {
          delegateCalls.push(contractAddress);
          return contractAddress.toLowerCase() === authoritativeContractAddr.toLowerCase();
        },
        now: FIXED_NOW,
      });

      const suspendedHeader = await signDisclosureHeader({
        account: activeViewerAcct,
        targetSid: SID_TARGET,
        planId: PLAN_A,
        orderId: ORDER_ROOT,
        scope: "profile",
        nonce: b32("d101"),
      });
      const suspendedRes = await router.handle({
        method: "GET",
        pathname: `/store/suppliers/${SID_TARGET}`,
        query: { planId: PLAN_A, orderId: ORDER_ROOT },
        headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: suspendedHeader },
      });
      expect(suspendedRes.status).toBe(200);
      expect(decodeStoreSupplierResponse(suspendedRes.body).supplier.profile).toBeUndefined();
      expect(delegateCalls).toEqual([]);

      chainReadClient.setIdentityState(
        makeIdentityState({
          suppliers: [
            makeOnChainSupplier(SID_VIEWER, activeViewerAcct.address, "active"),
            makeOnChainSupplier(SID_PUBLIC, authoritativeContractAddr, "active"),
            makeOnChainSupplier(SID_TARGET, targetAcct.address, "active"),
          ],
        }),
      );
      const activeHeader = await signDisclosureHeader({
        account: activeViewerAcct,
        targetSid: SID_TARGET,
        planId: PLAN_A,
        orderId: ORDER_ROOT,
        scope: "profile",
        nonce: b32("d102"),
      });
      const activeRes = await router.handle({
        method: "GET",
        pathname: `/store/suppliers/${SID_TARGET}`,
        query: { planId: PLAN_A, orderId: ORDER_ROOT },
        headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: activeHeader },
      });
      expect(activeRes.status).toBe(200);
      expect(delegateCalls).toEqual([authoritativeContractAddr]);
      expect(decodeStoreSupplierResponse(activeRes.body).supplier.profile?.displayName).toBe(
        "Delegated Private Target",
      );
    });
  });

  it("uses each linked order's own blockNumber for KYB authorizedAtEvent and records the effective matched policyVersion", async () => {
    const pubAAcct = privateKeyToAccount(generatePrivateKey());
    const pubBAcct = privateKeyToAccount(generatePrivateKey());
    const viewer = privateKeyToAccount(generatePrivateKey());
    const upstreamSupplier = privateKeyToAccount(generatePrivateKey());
    const regAcct = privateKeyToAccount(generatePrivateKey());
    const registrarAddr = regAcct.address.toLowerCase() as Address;

    await withIsolatedRegistry({}, async ({ registry: isoRegistry }) => {
      await registerSignedProfile(isoRegistry, {
        account: upstreamSupplier,
        sid: SID_UPSTREAM,
        visibility: "private",
        displayName: "Linked Upstream Private",
      });
      await registerSignedKyb(isoRegistry, {
        registrar: regAcct,
        sid: SID_UPSTREAM,
        proofHash: b32("99"),
      });
      await registerSignedPolicy(isoRegistry, {
        publisher: pubAAcct,
        planId: PLAN_A,
        planHash: PLAN_HASH_A,
        version: 1,
        rules: [{ viewerStageId: STAGE_TARGET_2, targetStageIds: [STAGE_TARGET] }],
      });
      await registerSignedPolicy(isoRegistry, {
        publisher: pubBAcct,
        planId: PLAN_B,
        planHash: PLAN_HASH_B,
        version: 3,
        rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_UPSTREAM] }],
      });

      const linkUpToRoot = makeDockLink({
        linkId: b32("f10"),
        dkid: DKID_IN,
        fromPlanId: PLAN_B,
        fromOrderId: ORDER_UPSTREAM,
        toPlanId: PLAN_A,
        toOrderId: ORDER_ROOT,
        blockNumber: "11",
      });

      const router = createStoreApiRouter({
        registry: isoRegistry,
        chainReadClient: makeChainReadStub({
          identityState: makeIdentityState({
            suppliers: [
              makeOnChainSupplier(SID_VIEWER, viewer.address, "active"),
              makeOnChainSupplier(SID_UPSTREAM, upstreamSupplier.address, "active"),
            ],
            registrars: { [registrarAddr]: false },
            registrarHistory: {
              [registrarAddr]: [
                { blockNumber: "2", allowed: true },
                { blockNumber: "9", allowed: false },
              ],
            },
          }),
          plans: [
            makeOnChainPlan({ planId: PLAN_A, planHash: PLAN_HASH_A, publisher: pubAAcct.address }),
            makeOnChainPlan({ planId: PLAN_B, planHash: PLAN_HASH_B, publisher: pubBAcct.address }),
          ],
          orders: [
            makeOrder({
              planId: PLAN_A,
              planHash: PLAN_HASH_A,
              orderId: ORDER_ROOT,
              blockNumber: "12",
              incoming: [linkUpToRoot],
            }),
            makeOrder({
              planId: PLAN_B,
              planHash: PLAN_HASH_B,
              orderId: ORDER_UPSTREAM,
              blockNumber: "5",
              assignments: [
                { stageId: STAGE_VIEWER, supplierId: SID_VIEWER, supplierAccount: viewer.address },
                {
                  stageId: STAGE_UPSTREAM,
                  supplierId: SID_UPSTREAM,
                  supplierAccount: upstreamSupplier.address,
                },
              ],
              outgoing: [linkUpToRoot],
            }),
          ],
        }),
        now: FIXED_NOW,
      });

      const header = await signDisclosureHeader({
        account: viewer,
        planId: PLAN_A,
        orderId: ORDER_ROOT,
        scope: "proof_pack",
        nonce: b32("d201"),
      });
      const res = await router.handle({
        method: "GET",
        pathname: `/store/compliance-proof-packs/${PLAN_A}/${ORDER_ROOT}`,
        headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: header },
      });
      expect(res.status).toBe(200);
      const { proofPack } = decodeStoreComplianceProofPackResponse(res.body);
      const upstream = proofPack.participants.find((p) => p.sid === SID_UPSTREAM);
      expect(upstream?.profile?.displayName).toBe("Linked Upstream Private");
      expect(upstream?.kybAttestations).toHaveLength(1);
      expect(upstream?.kybAttestations[0]?.authorizedAtEvent).toBe(true);
      expect(proofPack.disclosureReceipt?.policyVersion).toBe(3);
    });
  });

  it("enforces fail-closed admin auth, HTTP body/Host guards, and StoreAdminClient round-trip across all 5 write endpoints", async () => {
    const adminToken = "zhixu-store-admin-test-token-2026";
    const tokenHash = hashAdminToken(adminToken);
    const pubAcct = privateKeyToAccount(generatePrivateKey());
    const regAcct = privateKeyToAccount(generatePrivateKey());
    const supAcct = privateKeyToAccount(generatePrivateKey());
    const strangerAcct = privateKeyToAccount(generatePrivateKey());

    await withIsolatedRegistry({}, async ({ registry: isoRegistry }) => {
      const chainReadClient = makeChainReadStub({
        identityState: makeIdentityState({
          suppliers: [makeOnChainSupplier(SID_TARGET, supAcct.address, "active")],
          registrars: { [regAcct.address.toLowerCase()]: true },
          registrarHistory: {
            [regAcct.address.toLowerCase()]: [{ blockNumber: "1", allowed: true }],
          },
        }),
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

        const badHostStatus = await new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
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
        });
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

        const unauthClient = createStoreAdminClient({ baseUrl: securedUrl });
        const wrongTokenClient = createStoreAdminClient({
          baseUrl: securedUrl,
          adminToken: "wrong-token",
        });
        const adminClient = createStoreAdminClient({
          baseUrl: securedUrl,
          adminToken,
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

        await expect(
          unauthClient.registerZhixuRecord({ ...zhixuFields, signature: zhixuSig }),
        ).rejects.toMatchObject({
          name: "StoreAdminError",
          code: "unauthorized",
          status: 401,
          serverErrorCode: "admin_auth_required",
        });
        await expect(
          wrongTokenClient.registerZhixuRecord({ ...zhixuFields, signature: zhixuSig }),
        ).rejects.toMatchObject({
          name: "StoreAdminError",
          code: "forbidden",
          status: 403,
          serverErrorCode: "admin_auth_forbidden",
        });
        await expect(
          adminClient.registerZhixuRecord({ ...zhixuFields, signature: forgedSig }),
        ).rejects.toMatchObject({
          name: "StoreAdminError",
          code: "validation",
          status: 400,
          serverErrorCode: "registry_signature_invalid",
        });
        await expect(
          adminClient.registerZhixuRecord({ ...zhixuFields, version: 0, signature: zhixuSig }),
        ).rejects.toMatchObject({
          name: "StoreAdminError",
          code: "validation",
          status: 400,
          serverErrorCode: "registry_input_invalid",
        });

        const createdZhixu = await adminClient.registerZhixuRecord({
          ...zhixuFields,
          signature: zhixuSig,
        });
        expect(createdZhixu.displayName).toBe("Admin Registered Plan");

        const conflictErr = await adminClient
          .registerZhixuRecord({ ...zhixuFields, signature: zhixuSig })
          .catch((error: unknown) => error);
        expect(conflictErr).toBeInstanceOf(StoreAdminError);
        expect(conflictErr).toMatchObject({
          code: "conflict",
          status: 409,
          serverErrorCode: "registry_entry_conflict",
          conflictKey: {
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
        const createdKyz = await adminClient.registerZhixuAttestation({
          ...kyzFields,
          signature: await regAcct.signTypedData(buildZhixuAttestationRecordTypedData(kyzFields)),
        });
        expect(createdKyz.attesterName).toBe("Admin KYZ Registrar");

        const policyFields = {
          chainId: CHAIN_ID,
          planId: PLAN_A,
          planHash: PLAN_HASH_A,
          version: 1,
          rules: [{ viewerStageId: STAGE_VIEWER, targetStageIds: [STAGE_TARGET] }],
          registeredBy: pubAcct.address,
        };
        const createdPolicy = await adminClient.registerVisibilityPolicy({
          ...policyFields,
          signature: await pubAcct.signTypedData(buildVisibilityPolicyRecordTypedData(policyFields)),
        });
        expect(createdPolicy.version).toBe(1);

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
        const createdProfile = await adminClient.registerSupplierProfile({
          ...profileFields,
          signature: await supAcct.signTypedData(buildSupplierProfileRecordTypedData(profileFields)),
        });
        expect(createdProfile.displayName).toBe("Admin Public Supplier");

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
        const createdKyb = await adminClient.registerSupplierKybAttestation({
          ...kybFields,
          signature: await regAcct.signTypedData(
            buildSupplierKybAttestationRecordTypedData(kybFields),
          ),
        });
        expect(createdKyb.level).toBe("tier-2");

        const readClient = createStoreReadClient({ baseUrl: securedUrl });
        const planRead = await readClient.getPlan(PLAN_A);
        expect(planRead?.descriptor?.displayName).toBe("Admin Registered Plan");
        expect(planRead?.attestations).toHaveLength(1);
        const supplierRead = await readClient.getSupplier(SID_TARGET);
        expect(supplierRead?.profile?.displayName).toBe("Admin Public Supplier");
        expect(supplierRead?.kybAttestations).toHaveLength(1);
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
      const chainReadClient = makeChainReadStub({
        identityState: makeIdentityState({ suppliers: [] }),
      });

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

  it("bounds runAnchorKeeperCli polling results to O(1) and removes SIGINT/SIGTERM listeners on exit", async () => {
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
        UVP_COMPLIANCE_ANCHOR_ADDRESS: REGISTRY_ADDR,
        ZHIXU_ANCHORER_PRIVATE_KEY: `0x${"22".repeat(32)}`,
        UVP_CHAIN_ID: String(CHAIN_ID),
      };

      await withIsolatedRegistry({}, async ({ registry: isoRegistry }) => {
        const beforeSigint = process.listenerCount("SIGINT");
        const beforeSigterm = process.listenerCount("SIGTERM");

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
});
