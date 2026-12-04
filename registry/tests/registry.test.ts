// Registry behavior: signed append-only ZhixuRecord, ZhixuAttestationRecord, SupplierProfileRecord, SupplierKybAttestationRecord, VisibilityPolicyRecord, and DisclosureReceiptRecord.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Client, Pool, type PoolClient } from "pg";
import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  PostgresZhixuRegistryStore,
  RegistryEntryConflictError,
  RegistrySignatureError,
  RegistryStorageError,
  RegistryValidationError,
  REGISTRY_MAX_LIST_ITEMS,
  REGISTRY_MAX_QUERY_ATTESTER_ACCOUNTS,
  REGISTRY_MAX_QUERY_LIMIT,
  REGISTRY_MAX_QUERY_PLAN_IDS,
  REGISTRY_MAX_QUERY_REGISTRAR_ACCOUNTS,
  REGISTRY_MAX_QUERY_SIDS,
  REGISTRY_MAX_TEXT_BYTES,
  runRegistryMigrations,
  validateVisibilityPolicyRecordInput,
  verifyDisclosureRequestSignature,
  type SupplierKybAttestationRecordFields,
  type SupplierProfileRecordFields,
  type VerifiedDisclosureRequest,
  type VisibilityPolicyRecordFields,
  type ZhixuAttestationRecordFields,
  type ZhixuRecordFields
} from "@zhixu-store/registry";
import {
  ZERO_ADDRESS,
  buildDisclosureRequestTypedData,
  buildSupplierKybAttestationRecordTypedData,
  buildSupplierProfileRecordTypedData,
  buildVisibilityPolicyRecordTypedData,
  buildZhixuAttestationRecordTypedData,
  buildZhixuRecordTypedData
} from "@zhixu-store/contract";

const testDatabaseUrl = process.env.ZHIXU_REGISTRY_POSTGRES_TEST_URL;
if (!testDatabaseUrl) {
  throw new Error("ZHIXU_REGISTRY_POSTGRES_TEST_URL is required to run registry tests");
}

const schema = `zhixu_registry_test_${randomBytes(6).toString("hex")}`;
const fixedNow = new Date("2026-10-26T12:00:00.000Z");
const chainId = 31337;
const alice = privateKeyToAccount(`0x${"11".repeat(32)}`);
const bob = privateKeyToAccount(`0x${"22".repeat(32)}`);
const carol = privateKeyToAccount(`0x${"33".repeat(32)}`);

let admin: Client;
let pool: Pool;
let store: PostgresZhixuRegistryStore;

before(async () => {
  admin = new Client({ connectionString: testDatabaseUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.query(`SET search_path TO ${schema}`);
  await runRegistryMigrations(admin, { now: () => fixedNow });
  pool = new Pool({
    connectionString: testDatabaseUrl,
    options: `-c search_path=${schema}`
  });
  store = new PostgresZhixuRegistryStore({ pool, now: () => fixedNow });
});

after(async () => {
  await pool?.end();
  if (admin) {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});

describe("zhixu records", () => {
  it("appends versioned signed zhixu records, reads latest, and rejects duplicate version", async () => {
    const planId = randomPlanId();
    const planHash = randomPlanId();
    const v1Fields = zhixuFields({
      planId,
      planHash,
      version: 1,
      displayName: "Trade Order v1",
      regions: ["cn-east", "eu-west"],
      categories: ["trade"],
      capabilities: ["escrow"]
    });
    const v2Fields = zhixuFields({
      planId,
      planHash,
      version: 2,
      displayName: "Trade Order v2",
      regions: ["eu-west"],
      categories: ["logistics"],
      capabilities: ["cold-chain"],
      descriptorUri: "ipfs://zhixu-descriptor-v2",
      descriptorHash: `0x${"bb".repeat(32)}`
    });

    const v1Sig = await signZhixu(v1Fields);
    const v1 = await store.registerZhixuRecord({ ...v1Fields, signature: v1Sig });
    assert.equal(v1.createdAt, fixedNow.toISOString());
    assert.equal(v1.signature, v1Sig.toLowerCase());
    assert.equal(v1.version, 1);
    assert.deepEqual(Object.keys(v1).sort(), [
      "capabilities",
      "categories",
      "chainId",
      "createdAt",
      "descriptorHash",
      "descriptorUri",
      "displayName",
      "planHash",
      "planId",
      "regions",
      "registeredBy",
      "signature",
      "version"
    ]);

    const v2 = await store.registerZhixuRecord({ ...v2Fields, signature: await signZhixu(v2Fields) });
    assert.deepEqual(
      await store.getLatestZhixuRecord({ chainId, planId, planHash, registeredBy: alice.address }),
      v2
    );
    assert.deepEqual(await store.getLatestZhixuRecord({ chainId, planId, planHash }), v2);

    const conflicting = { ...v2Fields, displayName: "Conflicting v2" };
    await assert.rejects(
      store.registerZhixuRecord({ ...conflicting, signature: await signZhixu(conflicting) }),
      (error: unknown) =>
        error instanceof RegistryEntryConflictError && error.code === "registry_entry_conflict"
    );
    assert.deepEqual(
      await store.getLatestZhixuRecord({ chainId, planId, planHash, registeredBy: alice.address }),
      v2
    );
  });

  it("isolates publishers via registeredByByPlanKey and filters latest records without matching superseded versions", async () => {
    const planA = randomPlanId();
    const hashA = randomPlanId();
    const planB = randomPlanId();
    const hashB = randomPlanId();

    const aV1Fields = zhixuFields({
      planId: planA,
      planHash: hashA,
      version: 1,
      displayName: "Plan A v1",
      regions: ["us-west"],
      categories: ["warehousing"],
      capabilities: ["bonded"],
      registeredBy: alice.address.toLowerCase()
    });
    const aV2Fields = zhixuFields({
      planId: planA,
      planHash: hashA,
      version: 2,
      displayName: "Plan A v2",
      regions: ["eu-west"],
      categories: ["freight"],
      capabilities: ["air-cargo"],
      registeredBy: alice.address.toLowerCase()
    });
    const bobShadowOnA = zhixuFields({
      planId: planA,
      planHash: hashA,
      version: 999,
      displayName: "Bob Shadow On A",
      regions: ["eu-west"],
      categories: ["freight"],
      capabilities: ["shadow"],
      registeredBy: bob.address.toLowerCase()
    });
    const bobBFields = zhixuFields({
      planId: planB,
      planHash: hashB,
      version: 1,
      displayName: "Plan B v1",
      regions: ["eu-west", "ap-southeast"],
      categories: ["freight"],
      capabilities: ["sea-cargo"],
      registeredBy: bob.address.toLowerCase()
    });
    const aliceShadowOnB = zhixuFields({
      planId: planB,
      planHash: hashB,
      version: 500,
      displayName: "Alice Shadow On B",
      regions: ["eu-west"],
      categories: ["freight"],
      capabilities: ["shadow"],
      registeredBy: alice.address.toLowerCase()
    });

    await store.registerZhixuRecord({ ...aV1Fields, signature: await signZhixu(aV1Fields, alice) });
    const aLatest = await store.registerZhixuRecord({
      ...aV2Fields,
      signature: await signZhixu(aV2Fields, alice)
    });
    const bobShadow = await store.registerZhixuRecord({
      ...bobShadowOnA,
      signature: await signZhixu(bobShadowOnA, bob)
    });
    const bobB = await store.registerZhixuRecord({
      ...bobBFields,
      signature: await signZhixu(bobBFields, bob)
    });
    await store.registerZhixuRecord({
      ...aliceShadowOnB,
      signature: await signZhixu(aliceShadowOnB, alice)
    });

    assert.deepEqual(
      await store.getLatestZhixuRecord({ chainId, planId: planA, planHash: hashA, registeredBy: alice.address }),
      aLatest
    );
    assert.deepEqual(
      await store.getLatestZhixuRecord({ chainId, planId: planA, planHash: hashA, registeredBy: bob.address }),
      bobShadow
    );

    const byAuthoritativePublisher = await store.listLatestZhixuRecords({
      chainId,
      registeredByByPlanKey: new Map([
        [`0x${planA.slice(2).toUpperCase()}:0x${hashA.slice(2).toUpperCase()}`, alice.address],
        [`${planB}:${hashB}`, bob.address]
      ])
    });
    const expectedAuthoritative = [aLatest, bobB].sort((left, right) =>
      `${left.planId}:${left.planHash}:${left.registeredBy}`.localeCompare(
        `${right.planId}:${right.planHash}:${right.registeredBy}`
      )
    );
    assert.deepEqual(byAuthoritativePublisher, expectedAuthoritative);

    assert.deepEqual(
      await store.listLatestZhixuRecords({
        chainId,
        planIds: [planA, planA],
        region: "us-west"
      }),
      []
    );
    assert.deepEqual(
      await store.listLatestZhixuRecords({
        chainId,
        planIds: [planA, planB],
        region: "eu-west",
        category: "freight",
        capability: "air-cargo"
      }),
      [aLatest]
    );
    assert.deepEqual(
      await store.listLatestZhixuRecords({
        chainId,
        planIds: [planA, planA]
      }),
      [aLatest, bobShadow].sort((left, right) =>
        left.registeredBy.localeCompare(right.registeredBy)
      )
    );
    assert.deepEqual(
      await store.listLatestZhixuRecords({ chainId, planIds: [] }),
      []
    );
    assert.deepEqual(
      await store.listLatestZhixuRecords({ chainId, registeredByByPlanKey: new Map() }),
      []
    );
  });

  it("rejects invalid descriptor bounds, zero descriptorHash with descriptorUri, bad query keys, wrong signer, and tampered fields", async () => {
    const oversizedFields = zhixuFields({
      descriptorUri: `ipfs://${"a".repeat(REGISTRY_MAX_TEXT_BYTES)}`
    });
    await assert.rejects(
      store.registerZhixuRecord({ ...oversizedFields, signature: await signZhixu(oversizedFields) }),
      (error: unknown) =>
        error instanceof RegistryValidationError && error.code === "registry_input_invalid"
    );
    assert.equal(await store.getLatestZhixuRecord(recordLookupKey(oversizedFields)), undefined);

    const zeroHashFields = zhixuFields({
      descriptorUri: "ipfs://needs-hash",
      descriptorHash: `0x${"00".repeat(32)}`
    });
    await assert.rejects(
      store.registerZhixuRecord({ ...zeroHashFields, signature: `0x${"ab".repeat(65)}` }),
      (error: unknown) =>
        error instanceof RegistryValidationError && error.code === "registry_input_invalid"
    );

    await assert.rejects(
      store.listLatestZhixuRecords({
        chainId,
        registeredByByPlanKey: new Map([["not-a-plan-key", alice.address]])
      }),
      (error: unknown) =>
        error instanceof RegistryValidationError && error.code === "registry_input_invalid"
    );
    const tooManyPlanIds = Array.from(
      { length: REGISTRY_MAX_QUERY_PLAN_IDS + 1 },
      () => randomPlanId()
    );
    await assert.rejects(
      store.listLatestZhixuRecords({ chainId, planIds: tooManyPlanIds }),
      (error: unknown) =>
        error instanceof RegistryValidationError && error.code === "registry_input_invalid"
    );

    const wrongSignerFields = zhixuFields({ registeredBy: alice.address.toLowerCase() });
    await assert.rejects(
      store.registerZhixuRecord({
        ...wrongSignerFields,
        signature: await signZhixu(wrongSignerFields, bob)
      }),
      (error: unknown) =>
        error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );
    assert.equal(await store.getLatestZhixuRecord(recordLookupKey(wrongSignerFields)), undefined);

    const signedFields = zhixuFields();
    const signature = await signZhixu(signedFields);
    const tampered: ZhixuRecordFields = { ...signedFields, displayName: "Tampered Name" };
    await assert.rejects(
      store.registerZhixuRecord({ ...tampered, signature }),
      (error: unknown) =>
        error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );
    assert.equal(await store.getLatestZhixuRecord(recordLookupKey(signedFields)), undefined);
  });
});

describe("zhixu attestations", () => {
  it("appends signed attestations anchored to descriptorHash, rejects bad signatures and conflicts, and isolates planHash and asOf", async () => {
    const planId = randomPlanId();
    const planHashA = randomPlanId();
    const planHashB = randomPlanId();

    const v1Fields = zhixuAttestationFields({
      planId,
      planHash: planHashA,
      version: 1,
      status: "attested",
      attestedAt: "2026-01-10T00:00:00.000Z",
      attesterAccount: alice.address.toLowerCase()
    });
    const v2Fields = zhixuAttestationFields({
      planId,
      planHash: planHashA,
      version: 2,
      status: "revoked",
      attestedAt: "2026-06-15T00:00:00.000Z",
      attesterAccount: alice.address.toLowerCase()
    });
    const bobFields = zhixuAttestationFields({
      planId,
      planHash: planHashA,
      version: 1,
      status: "attested",
      attestedAt: "2026-03-20T00:00:00.000Z",
      attesterAccount: bob.address.toLowerCase()
    });
    const otherHashFields = zhixuAttestationFields({
      planId,
      planHash: planHashB,
      version: 1,
      status: "attested",
      attestedAt: "2026-02-01T00:00:00.000Z",
      attesterAccount: alice.address.toLowerCase()
    });

    await assert.rejects(
      store.registerZhixuAttestation({
        ...v1Fields,
        signature: await signZhixuAttestation(v1Fields, bob)
      }),
      (error: unknown) =>
        error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );
    const v1Sig = await signZhixuAttestation(v1Fields, alice);
    await assert.rejects(
      store.registerZhixuAttestation({
        ...v1Fields,
        descriptorHash: `0x${"ff".repeat(32)}`,
        signature: v1Sig
      }),
      (error: unknown) =>
        error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );

    const v1 = await store.registerZhixuAttestation({ ...v1Fields, signature: v1Sig });
    const v2 = await store.registerZhixuAttestation({
      ...v2Fields,
      signature: await signZhixuAttestation(v2Fields, alice)
    });
    const bobAttestation = await store.registerZhixuAttestation({
      ...bobFields,
      signature: await signZhixuAttestation(bobFields, bob)
    });
    const otherHashAttestation = await store.registerZhixuAttestation({
      ...otherHashFields,
      signature: await signZhixuAttestation(otherHashFields, alice)
    });

    await assert.rejects(
      store.registerZhixuAttestation({
        ...v1Fields,
        level: "L3",
        signature: await signZhixuAttestation({ ...v1Fields, level: "L3" }, alice)
      }),
      (error: unknown) =>
        error instanceof RegistryEntryConflictError && error.code === "registry_entry_conflict"
    );

    const asOfApril = await store.listZhixuAttestations({
      chainId,
      planId,
      planHash: planHashA,
      asOf: "2026-04-01T00:00:00.000Z"
    });
    assert.deepEqual(
      asOfApril,
      [v1, bobAttestation].sort((left, right) =>
        left.attesterAccount.localeCompare(right.attesterAccount)
      )
    );

    const latestAllHashes = await store.listLatestZhixuAttestations({
      chainId,
      planIds: [planId, planId]
    });
    assert.deepEqual(
      latestAllHashes,
      [v2, bobAttestation, otherHashAttestation].sort((left, right) =>
        `${left.planId}:${left.planHash}:${left.attesterAccount}`.localeCompare(
          `${right.planId}:${right.planHash}:${right.attesterAccount}`
        )
      )
    );

    assert.deepEqual(
      await store.listLatestZhixuAttestations({
        chainId,
        planId,
        planHash: planHashA,
        attesterAccounts: [alice.address, alice.address],
        asOf: "2026-04-01T00:00:00.000Z"
      }),
      [v1]
    );

    for (const invalidAsOf of [
      "2026-04-01",
      "2026-04-01T00:00:00+08:00",
      "2026-02-30T00:00:00Z",
      "not-a-timestamp"
    ]) {
      await assert.rejects(
        store.listZhixuAttestations({ chainId, planId, asOf: invalidAsOf }),
        (error: unknown) =>
          error instanceof RegistryValidationError && error.code === "registry_input_invalid"
      );
    }
  });

  it("blocks lower-address eclipse spam via attesterAccounts and returns latest revoked version before LIMIT", async () => {
    const planId = randomPlanId();
    const planHash = randomPlanId();
    const [attacker, authAttesterA, authAttesterB] = [alice, bob, carol].sort((left, right) =>
      left.address.toLowerCase().localeCompare(right.address.toLowerCase())
    );
    assert.ok(attacker && authAttesterA && authAttesterB);

    for (let version = 1; version <= 4; version += 1) {
      const spamFields = zhixuAttestationFields({
        planId,
        planHash,
        version,
        status: "attested",
        attesterName: `Spam ${version}`,
        attesterAccount: attacker.address.toLowerCase()
      });
      await store.registerZhixuAttestation({
        ...spamFields,
        signature: await signZhixuAttestation(spamFields, attacker)
      });
    }

    const authAV1Fields = zhixuAttestationFields({
      planId,
      planHash,
      version: 1,
      status: "attested",
      attestedAt: "2026-02-01T00:00:00.000Z",
      attesterAccount: authAttesterA.address.toLowerCase()
    });
    const authAV2Fields = zhixuAttestationFields({
      planId,
      planHash,
      version: 2,
      status: "revoked",
      attestedAt: "2026-05-01T00:00:00.000Z",
      attesterAccount: authAttesterA.address.toLowerCase()
    });
    const authBV1Fields = zhixuAttestationFields({
      planId,
      planHash,
      version: 1,
      status: "attested",
      attestedAt: "2026-03-01T00:00:00.000Z",
      attesterAccount: authAttesterB.address.toLowerCase()
    });

    const authAV1 = await store.registerZhixuAttestation({
      ...authAV1Fields,
      signature: await signZhixuAttestation(authAV1Fields, authAttesterA)
    });
    const authAV2 = await store.registerZhixuAttestation({
      ...authAV2Fields,
      signature: await signZhixuAttestation(authAV2Fields, authAttesterA)
    });
    const authBV1 = await store.registerZhixuAttestation({
      ...authBV1Fields,
      signature: await signZhixuAttestation(authBV1Fields, authAttesterB)
    });

    const unfiltered = await store.listZhixuAttestations({ chainId, planId, planHash, limit: 3 });
    assert.equal(unfiltered.length, 3);
    assert.ok(unfiltered.every((row) => row.attesterAccount === attacker.address.toLowerCase()));

    assert.deepEqual(
      await store.listZhixuAttestations({
        chainId,
        planId,
        planHash,
        attesterAccounts: [authAttesterB.address, authAttesterA.address],
        limit: 5
      }),
      [authAV1, authAV2, authBV1]
    );
    assert.deepEqual(
      await store.listLatestZhixuAttestations({
        chainId,
        planId,
        planHash,
        attesterAccounts: [authAttesterB.address, authAttesterA.address],
        limit: 5
      }),
      [authAV2, authBV1]
    );
    assert.deepEqual(
      await store.listZhixuAttestations({
        chainId,
        planId,
        planHash,
        attesterAccount: authAttesterA.address,
        limit: 1
      }),
      [authAV1]
    );
    assert.deepEqual(
      await store.listLatestZhixuAttestations({
        chainId,
        planId,
        planHash,
        attesterAccount: authAttesterA.address,
        limit: 1
      }),
      [authAV2]
    );
    assert.deepEqual(
      await store.listZhixuAttestations({ chainId, planId, planHash, attesterAccounts: [] }),
      []
    );

    const tooManyAttesters = Array.from(
      { length: REGISTRY_MAX_QUERY_ATTESTER_ACCOUNTS + 1 },
      () => alice.address
    );
    await assert.rejects(
      store.listZhixuAttestations({ chainId, planId, attesterAccounts: tooManyAttesters }),
      (error: unknown) =>
        error instanceof RegistryValidationError && error.code === "registry_input_invalid"
    );
  });
});

describe("supplier profiles", () => {
  it("appends versions, reads latest and history, and rejects duplicate (chainId, sid, version)", async () => {
    const sid = randomPlanId();
    const v1Fields = supplierProfileFields({
      sid,
      version: 1,
      displayName: "Acme v1",
      regions: ["cn-east", "eu-west"],
      categories: ["logistics"],
      capabilities: ["cold-chain"]
    });
    const v2Fields = supplierProfileFields({
      sid,
      version: 2,
      displayName: "Acme v2",
      regions: ["eu-west"],
      categories: ["inspection"],
      capabilities: ["customs"]
    });

    const v1 = await store.registerSupplierProfile({
      ...v1Fields,
      signature: await signSupplierProfile(v1Fields)
    });
    const v2 = await store.registerSupplierProfile({
      ...v2Fields,
      signature: await signSupplierProfile(v2Fields)
    });

    assert.deepEqual(await store.getLatestSupplierProfile({ chainId, sid }), v2);
    assert.deepEqual(await store.listSupplierProfileHistory({ chainId, sid }), [v1, v2]);

    const duplicate = supplierProfileFields({
      sid,
      version: 2,
      displayName: "Acme v2 conflicting"
    });
    await assert.rejects(
      store.registerSupplierProfile({
        ...duplicate,
        signature: await signSupplierProfile(duplicate)
      }),
      (error: unknown) =>
        error instanceof RegistryEntryConflictError && error.code === "registry_entry_conflict"
    );
    assert.deepEqual(await store.getLatestSupplierProfile({ chainId, sid }), v2);
  });

  it("rejects supplier profile signature from a wallet other than registeredBy", async () => {
    const sid = randomPlanId();
    const fields = supplierProfileFields({ sid, registeredBy: alice.address.toLowerCase() });

    await assert.rejects(
      store.registerSupplierProfile({
        ...fields,
        signature: await signSupplierProfile(fields, bob)
      }),
      (error: unknown) =>
        error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );
    assert.equal(await store.getLatestSupplierProfile({ chainId, sid }), undefined);
  });

  it("filters latest supplier profiles by sids, region, category, capability, and visibility without matching superseded versions", async () => {
    const sidA = randomPlanId();
    const sidB = randomPlanId();

    const aV1 = supplierProfileFields({
      sid: sidA,
      version: 1,
      regions: ["us-west"],
      categories: ["warehousing"],
      capabilities: ["bonded"],
      visibility: "public"
    });
    const aV2 = supplierProfileFields({
      sid: sidA,
      version: 2,
      regions: ["ap-southeast"],
      categories: ["freight"],
      capabilities: ["air-cargo"],
      visibility: "public"
    });
    const bV1 = supplierProfileFields({
      sid: sidB,
      version: 1,
      regions: ["ap-southeast", "eu-central"],
      categories: ["freight"],
      capabilities: ["sea-cargo"]
    });

    await store.registerSupplierProfile({ ...aV1, signature: await signSupplierProfile(aV1) });
    const aLatest = await store.registerSupplierProfile({
      ...aV2,
      signature: await signSupplierProfile(aV2)
    });
    const bLatest = await store.registerSupplierProfile({
      ...bV1,
      signature: await signSupplierProfile(bV1)
    });

    assert.equal(aLatest.visibility, "public");
    assert.equal(bLatest.visibility, "private");
    assert.deepEqual(
      await store.listLatestSupplierProfiles({ chainId, sids: [sidA, sidB], visibility: "public" }),
      [aLatest]
    );
    assert.deepEqual(
      await store.listLatestSupplierProfiles({ chainId, sids: [sidA, sidB], visibility: "private" }),
      [bLatest]
    );
    assert.deepEqual(
      await store.listLatestSupplierProfiles({ chainId, sids: [sidA, sidB], region: "us-west" }),
      []
    );
    assert.deepEqual(
      await store.listLatestSupplierProfiles({
        chainId,
        sids: [sidA, sidB],
        region: "ap-southeast",
        category: "freight",
        capability: "air-cargo"
      }),
      [aLatest]
    );
    const byRegion = await store.listLatestSupplierProfiles({
      chainId,
      sids: [sidA, sidB],
      region: "ap-southeast"
    });
    assert.deepEqual(
      byRegion.map((item) => item.sid),
      [sidA, sidB].sort()
    );
    assert.deepEqual(
      await store.listLatestSupplierProfiles({
        chainId,
        sids: [sidA, sidB],
        capability: "sea-cargo"
      }),
      [bLatest]
    );
  });

  it("isolates supplier profiles by registeredBy so third-party high versions cannot shadow the authoritative supplier", async () => {
    const sidA = randomPlanId();
    const sidB = randomPlanId();

    const aliceFields = supplierProfileFields({
      sid: sidA,
      version: 1,
      displayName: "Authoritative Alice",
      registeredBy: alice.address.toLowerCase(),
      visibility: "public"
    });
    const bobShadowSameVersion = supplierProfileFields({
      sid: sidA,
      version: 1,
      displayName: "Bob Same Version",
      registeredBy: bob.address.toLowerCase(),
      visibility: "public"
    });
    const bobShadowHighVersion = supplierProfileFields({
      sid: sidA,
      version: 999_999,
      displayName: "Bob Shadow High Version",
      registeredBy: bob.address.toLowerCase(),
      visibility: "public"
    });
    const bobAuthForSidB = supplierProfileFields({
      sid: sidB,
      version: 1,
      displayName: "Authoritative Bob",
      registeredBy: bob.address.toLowerCase(),
      visibility: "public"
    });
    const aliceShadowForSidB = supplierProfileFields({
      sid: sidB,
      version: 500_000,
      displayName: "Alice Shadow For SidB",
      registeredBy: alice.address.toLowerCase(),
      visibility: "public"
    });

    const aliceProfile = await store.registerSupplierProfile({
      ...aliceFields,
      signature: await signSupplierProfile(aliceFields, alice)
    });
    await store.registerSupplierProfile({
      ...bobShadowSameVersion,
      signature: await signSupplierProfile(bobShadowSameVersion, bob)
    });
    const bobShadowProfile = await store.registerSupplierProfile({
      ...bobShadowHighVersion,
      signature: await signSupplierProfile(bobShadowHighVersion, bob)
    });
    const bobProfileB = await store.registerSupplierProfile({
      ...bobAuthForSidB,
      signature: await signSupplierProfile(bobAuthForSidB, bob)
    });
    await store.registerSupplierProfile({
      ...aliceShadowForSidB,
      signature: await signSupplierProfile(aliceShadowForSidB, alice)
    });

    assert.deepEqual(
      await store.getLatestSupplierProfile({
        chainId,
        sid: sidA,
        registeredBy: alice.address
      }),
      aliceProfile
    );
    assert.deepEqual(
      await store.getLatestSupplierProfile({
        chainId,
        sid: sidA,
        registeredBy: bob.address
      }),
      bobShadowProfile
    );
    assert.deepEqual(
      await store.listSupplierProfileHistory({
        chainId,
        sid: sidA,
        registeredBy: alice.address
      }),
      [aliceProfile]
    );

    const byTargetMap = await store.listLatestSupplierProfiles({
      chainId,
      registeredByBySid: new Map([
        [sidA, alice.address],
        [sidB, bob.address]
      ])
    });
    const expectedByTarget = [aliceProfile, bobProfileB].sort((left, right) =>
      left.sid.localeCompare(right.sid)
    );
    assert.deepEqual(byTargetMap, expectedByTarget);

    assert.deepEqual(
      await store.listLatestSupplierProfiles({
        chainId,
        sids: [sidA, sidB],
        registeredBy: alice.address,
        limit: 1
      }),
      [aliceProfile, (await store.getLatestSupplierProfile({ chainId, sid: sidB, registeredBy: alice.address }))!]
        .sort((left, right) => left.sid.localeCompare(right.sid))
        .slice(0, 1)
    );
  });

  it("rejects oversized profile arrays, oversized sids queries, and out-of-range query limits", async () => {
    const oversizedRegions = Array.from({ length: REGISTRY_MAX_LIST_ITEMS + 1 }, (_, i) => `r-${i}`);
    const fields = supplierProfileFields({ regions: oversizedRegions });

    await assert.rejects(
      store.registerSupplierProfile({
        ...fields,
        signature: await signSupplierProfile(fields)
      }),
      (error: unknown) =>
        error instanceof RegistryValidationError && error.code === "registry_input_invalid"
    );

    const tooManySids = Array.from({ length: REGISTRY_MAX_QUERY_SIDS + 1 }, () => randomPlanId());
    await assert.rejects(
      store.listLatestSupplierProfiles({ chainId, sids: tooManySids }),
      (error: unknown) =>
        error instanceof RegistryValidationError && error.code === "registry_input_invalid"
    );

    await assert.rejects(
      store.listLatestSupplierProfiles({ chainId, limit: 0 }),
      (error: unknown) =>
        error instanceof RegistryValidationError && error.code === "registry_input_invalid"
    );
    await assert.rejects(
      store.listSupplierProfileHistory({ chainId, sid: randomPlanId(), limit: REGISTRY_MAX_QUERY_LIMIT + 1 }),
      (error: unknown) =>
        error instanceof RegistryValidationError && error.code === "registry_input_invalid"
    );
  });

  it("lists deduplicated sorted supplier SIDs across profiles and KYB attestations isolated by chainId", async () => {
    const isolatedChainId = 84532;
    const otherChainId = 845320;
    const sidProfileOnly = randomPlanId();
    const sidKybOnly = randomPlanId();
    const sidBoth = randomPlanId();
    const sidOtherChain = randomPlanId();

    const p1 = supplierProfileFields({ chainId: isolatedChainId, sid: sidProfileOnly, version: 1 });
    const p2 = supplierProfileFields({ chainId: isolatedChainId, sid: sidProfileOnly, version: 2 });
    const pBoth = supplierProfileFields({ chainId: isolatedChainId, sid: sidBoth, version: 1 });
    const pOther = supplierProfileFields({ chainId: otherChainId, sid: sidOtherChain, version: 1 });
    const k1 = supplierKybFields({ chainId: isolatedChainId, sid: sidKybOnly, version: 1 });
    const k2 = supplierKybFields({ chainId: isolatedChainId, sid: sidKybOnly, version: 2 });
    const kBoth = supplierKybFields({ chainId: isolatedChainId, sid: sidBoth, version: 1 });

    await store.registerSupplierProfile({ ...p1, signature: await signSupplierProfile(p1) });
    await store.registerSupplierProfile({ ...p2, signature: await signSupplierProfile(p2) });
    await store.registerSupplierProfile({ ...pBoth, signature: await signSupplierProfile(pBoth) });
    await store.registerSupplierProfile({ ...pOther, signature: await signSupplierProfile(pOther) });
    await store.registerSupplierKybAttestation({ ...k1, signature: await signSupplierKyb(k1) });
    await store.registerSupplierKybAttestation({ ...k2, signature: await signSupplierKyb(k2) });
    await store.registerSupplierKybAttestation({ ...kBoth, signature: await signSupplierKyb(kBoth) });

    const expected = [sidProfileOnly, sidKybOnly, sidBoth].sort();
    assert.deepEqual(
      await store.listStoreSupplierSids({ chainId: isolatedChainId }),
      expected
    );
    assert.deepEqual(
      await store.listStoreSupplierSids({ chainId: isolatedChainId, limit: 2 }),
      expected.slice(0, 2)
    );
    await assert.rejects(
      store.listStoreSupplierSids({ chainId: isolatedChainId, limit: 0 }),
      (error: unknown) =>
        error instanceof RegistryValidationError && error.code === "registry_input_invalid"
    );
  });
});

describe("supplier kyb attestations", () => {
  it("appends signed attestations, rejects bad signatures and version conflicts, and filters by asOf", async () => {
    const sid = randomPlanId();
    const v1Fields = supplierKybFields({
      sid,
      version: 1,
      status: "attested",
      attestedAt: "2026-01-10T00:00:00.000Z",
      registrarAccount: alice.address.toLowerCase()
    });
    const v2Fields = supplierKybFields({
      sid,
      version: 2,
      status: "revoked",
      attestedAt: "2026-06-15T00:00:00.000Z",
      registrarAccount: alice.address.toLowerCase()
    });
    const bobFields = supplierKybFields({
      sid,
      version: 1,
      status: "attested",
      attestedAt: "2026-03-20T00:00:00.000Z",
      registrarAccount: bob.address.toLowerCase()
    });

    await assert.rejects(
      store.registerSupplierKybAttestation({
        ...v1Fields,
        signature: await signSupplierKyb(v1Fields, bob)
      }),
      (error: unknown) =>
        error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );

    const v1 = await store.registerSupplierKybAttestation({
      ...v1Fields,
      signature: await signSupplierKyb(v1Fields, alice)
    });
    const v2 = await store.registerSupplierKybAttestation({
      ...v2Fields,
      signature: await signSupplierKyb(v2Fields, alice)
    });
    const bobAttestation = await store.registerSupplierKybAttestation({
      ...bobFields,
      signature: await signSupplierKyb(bobFields, bob)
    });

    await assert.rejects(
      store.registerSupplierKybAttestation({
        ...v1Fields,
        level: "L3",
        signature: await signSupplierKyb({ ...v1Fields, level: "L3" }, alice)
      }),
      (error: unknown) =>
        error instanceof RegistryEntryConflictError && error.code === "registry_entry_conflict"
    );

    const asOfApril = await store.listSupplierKybAttestations({
      chainId,
      sid,
      asOf: "2026-04-01T00:00:00.000Z"
    });
    const expectedAsOfApril = [v1, bobAttestation].sort((left, right) =>
      left.registrarAccount.localeCompare(right.registrarAccount)
    );
    assert.deepEqual(asOfApril, expectedAsOfApril);

    const aliceHistory = await store.listSupplierKybAttestations({
      chainId,
      sids: [sid],
      registrarAccount: alice.address.toLowerCase()
    });
    assert.deepEqual(aliceHistory, [v1, v2]);

    assert.deepEqual(
      await store.listSupplierKybAttestations({
        chainId,
        sid,
        registrarAccount: alice.address.toLowerCase(),
        limit: 1
      }),
      [v1]
    );

    for (const invalidAsOf of [
      "2026-04-01",
      "2026-04-01T00:00:00+08:00",
      "2026-02-30T00:00:00Z",
      "not-a-timestamp"
    ]) {
      await assert.rejects(
        store.listSupplierKybAttestations({ chainId, sid, asOf: invalidAsOf }),
        (error: unknown) =>
          error instanceof RegistryValidationError && error.code === "registry_input_invalid"
      );
    }
  });

  it("filters by registrarAccounts to block lower-address eclipse spam and rejects invalid registrarAccounts queries", async () => {
    const sid = randomPlanId();
    const [attacker, authRegistrarA, authRegistrarB] = [alice, bob, carol].sort((left, right) =>
      left.address.toLowerCase().localeCompare(right.address.toLowerCase())
    );
    assert.ok(attacker && authRegistrarA && authRegistrarB);

    for (let version = 1; version <= 6; version += 1) {
      const spamFields = supplierKybFields({
        sid,
        version,
        status: "attested",
        registrarName: `Spam ${version}`,
        registrarAccount: attacker.address.toLowerCase()
      });
      await store.registerSupplierKybAttestation({
        ...spamFields,
        signature: await signSupplierKyb(spamFields, attacker)
      });
    }

    const authAV1Fields = supplierKybFields({
      sid,
      version: 1,
      status: "attested",
      attestedAt: "2026-02-01T00:00:00.000Z",
      registrarAccount: authRegistrarA.address.toLowerCase()
    });
    const authAV2Fields = supplierKybFields({
      sid,
      version: 2,
      status: "revoked",
      attestedAt: "2026-05-01T00:00:00.000Z",
      registrarAccount: authRegistrarA.address.toLowerCase()
    });
    const authBV1Fields = supplierKybFields({
      sid,
      version: 1,
      status: "attested",
      attestedAt: "2026-03-01T00:00:00.000Z",
      registrarAccount: authRegistrarB.address.toLowerCase()
    });

    const authAV1 = await store.registerSupplierKybAttestation({
      ...authAV1Fields,
      signature: await signSupplierKyb(authAV1Fields, authRegistrarA)
    });
    const authAV2 = await store.registerSupplierKybAttestation({
      ...authAV2Fields,
      signature: await signSupplierKyb(authAV2Fields, authRegistrarA)
    });
    const authBV1 = await store.registerSupplierKybAttestation({
      ...authBV1Fields,
      signature: await signSupplierKyb(authBV1Fields, authRegistrarB)
    });

    const unfiltered = await store.listSupplierKybAttestations({ chainId, sid, limit: 5 });
    assert.equal(unfiltered.length, 5);
    assert.ok(unfiltered.every((row) => row.registrarAccount === attacker.address.toLowerCase()));

    const filtered = await store.listSupplierKybAttestations({
      chainId,
      sid,
      registrarAccounts: [authRegistrarB.address, authRegistrarA.address],
      limit: 5
    });
    assert.deepEqual(filtered, [authAV1, authAV2, authBV1]);

    const latestFiltered = await store.listLatestSupplierKybAttestations({
      chainId,
      sid,
      registrarAccounts: [authRegistrarB.address, authRegistrarA.address],
      limit: 5
    });
    assert.deepEqual(latestFiltered, [authAV2, authBV1]);

    assert.deepEqual(
      await store.listSupplierKybAttestations({ chainId, sid, registrarAccounts: [] }),
      []
    );

    const tooManyRegistrars = Array.from(
      { length: REGISTRY_MAX_QUERY_REGISTRAR_ACCOUNTS + 1 },
      () => alice.address
    );
    await assert.rejects(
      store.listSupplierKybAttestations({ chainId, sid, registrarAccounts: tooManyRegistrars }),
      (error: unknown) =>
        error instanceof RegistryValidationError && error.code === "registry_input_invalid"
    );
    await assert.rejects(
      store.listSupplierKybAttestations({ chainId, sid, registrarAccounts: ["not-an-address"] }),
      (error: unknown) =>
        error instanceof RegistryValidationError && error.code === "registry_input_invalid"
    );
  });

  it("returns the latest revoked version per (sid, registrarAccount) even when history exceeds default LIMIT 500", async () => {
    const sid = randomPlanId();
    const totalVersions = 505;
    let v504: Awaited<ReturnType<typeof store.registerSupplierKybAttestation>> | undefined;
    let v505: Awaited<ReturnType<typeof store.registerSupplierKybAttestation>> | undefined;

    for (let version = 1; version <= totalVersions; version += 1) {
      const isRevoked = version === totalVersions;
      const fields = supplierKybFields({
        sid,
        version,
        status: isRevoked ? "revoked" : "attested",
        attestedAt: isRevoked ? "2026-06-01T00:00:00.000Z" : "2026-01-01T00:00:00.000Z",
        registrarAccount: alice.address.toLowerCase()
      });
      const record = await store.registerSupplierKybAttestation({
        ...fields,
        signature: await signSupplierKyb(fields, alice)
      });
      if (version === 504) {
        v504 = record;
      } else if (version === totalVersions) {
        v505 = record;
      }
    }
    assert.ok(v504 && v505);

    const defaultHistory = await store.listSupplierKybAttestations({
      chainId,
      sid,
      registrarAccounts: [alice.address]
    });
    assert.equal(defaultHistory.length, 500);
    assert.equal(defaultHistory[defaultHistory.length - 1]?.version, 500);

    assert.deepEqual(
      await store.listSupplierKybAttestations({
        chainId,
        sid,
        registrarAccounts: [alice.address],
        latestPerPair: true
      }),
      [v505]
    );
    assert.deepEqual(
      await store.listLatestSupplierKybAttestations({
        chainId,
        sid,
        registrarAccounts: [alice.address]
      }),
      [v505]
    );
    assert.deepEqual(
      await store.listLatestSupplierKybAttestations({
        chainId,
        sid,
        registrarAccounts: [alice.address],
        asOf: "2026-03-01T00:00:00.000Z"
      }),
      [v504]
    );
  });
});

describe("migrations and storage errors", () => {
  it("serializes concurrent migration runs on a pool without race errors", async () => {
    const concurrentSchema = `zhixu_registry_mig_${randomBytes(6).toString("hex")}`;
    await admin.query(`CREATE SCHEMA ${concurrentSchema}`);
    const concurrentPool = new Pool({
      connectionString: testDatabaseUrl,
      options: `-c search_path=${concurrentSchema}`
    });
    try {
      const [first, second] = await Promise.all([
        runRegistryMigrations(concurrentPool, { now: () => fixedNow }),
        runRegistryMigrations(concurrentPool, { now: () => fixedNow })
      ]);
      const combined = [...first, ...second].sort();
      assert.deepEqual(combined, ["0001_schema.sql"]);
    } finally {
      await concurrentPool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${concurrentSchema} CASCADE`);
    }
  });

  it("wraps underlying postgres failures in RegistryStorageError", async () => {
    const brokenPool = new Pool({
      connectionString: testDatabaseUrl,
      options: `-c search_path=zhixu_registry_missing_${randomBytes(4).toString("hex")}`
    });
    try {
      const brokenStore = new PostgresZhixuRegistryStore({ pool: brokenPool });
      await assert.rejects(
        brokenStore.getLatestSupplierProfile({ chainId, sid: randomPlanId() }),
        (error: unknown) =>
          error instanceof RegistryStorageError &&
          error.code === "registry_storage_error" &&
          error.operation === "getLatestSupplierProfile" &&
          error.pgCode === "42P01"
      );
    } finally {
      await brokenPool.end();
    }
  });

  it("destroys dirty transaction clients when BEGIN or ROLLBACK fails", async () => {
    const fields = visibilityPolicyFields({ planId: randomPlanId(), planHash: randomPlanId(), version: 1 });
    const signature = await signVisibilityPolicy(fields);

    const beginReleaseArgs: Array<boolean | Error | undefined> = [];
    const beginFailPool = {
      connect: async () =>
        ({
          query: async (sql: string) => {
            if (sql === "BEGIN") {
              throw new Error("begin failed");
            }
            return { rows: [], rowCount: 0 };
          },
          release: (destroy?: boolean | Error) => {
            beginReleaseArgs.push(destroy);
          }
        }) as unknown as PoolClient
    } as unknown as Pool;
    const beginFailStore = new PostgresZhixuRegistryStore({ pool: beginFailPool });
    await assert.rejects(
      beginFailStore.registerVisibilityPolicy({ ...fields, signature }),
      (error: unknown) =>
        error instanceof RegistryStorageError &&
        error.code === "registry_storage_error" &&
        error.operation === "registerVisibilityPolicy"
    );
    assert.deepEqual(beginReleaseArgs, [true]);

    const rollbackReleaseArgs: Array<boolean | Error | undefined> = [];
    const rollbackFailPool = {
      connect: async () =>
        ({
          query: async (sql: string) => {
            if (sql === "BEGIN") {
              return { rows: [], rowCount: 0 };
            }
            if (sql === "ROLLBACK") {
              throw new Error("rollback failed");
            }
            throw new Error("insert failed");
          },
          release: (destroy?: boolean | Error) => {
            rollbackReleaseArgs.push(destroy);
          }
        }) as unknown as PoolClient
    } as unknown as Pool;
    const rollbackFailStore = new PostgresZhixuRegistryStore({ pool: rollbackFailPool });
    await assert.rejects(
      rollbackFailStore.registerVisibilityPolicy({ ...fields, signature }),
      (error: unknown) =>
        error instanceof RegistryStorageError &&
        error.code === "registry_storage_error" &&
        error.operation === "registerVisibilityPolicy"
    );
    assert.deepEqual(rollbackReleaseArgs, [true]);
  });
});

describe("visibility policies", () => {
  it("appends signed visibility policy versions, returns latest with parsed rules, and rejects bad signature or duplicate version", async () => {
    const planId = randomPlanId();
    const planHash = randomPlanId();
    const viewerStageId = randomPlanId();
    const targetStageA = randomPlanId();
    const targetStageB = randomPlanId();

    const v1Fields = visibilityPolicyFields({
      planId,
      planHash,
      version: 1,
      rules: [
        {
          viewerStageId,
          targetStageIds: [targetStageA],
          includePrevious: true
        }
      ]
    });
    const v2Fields = visibilityPolicyFields({
      planId,
      planHash,
      version: 2,
      rules: [
        {
          viewerStageId,
          targetStageIds: [targetStageA, targetStageB],
          includeHistory: true,
          requireOnChainCommitment: true
        }
      ]
    });

    await assert.rejects(
      store.registerVisibilityPolicy({
        ...v1Fields,
        signature: await signVisibilityPolicy(v1Fields, bob)
      }),
      (error: unknown) =>
        error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );
    assert.equal(
      await store.getLatestVisibilityPolicy({
        chainId,
        planId,
        planHash,
        registeredBy: alice.address.toLowerCase()
      }),
      undefined
    );

    const v1 = await store.registerVisibilityPolicy({
      ...v1Fields,
      signature: await signVisibilityPolicy(v1Fields)
    });
    assert.equal(v1.version, 1);
    assert.deepEqual(v1.rules, [
      {
        viewerStageId,
        targetStageIds: [targetStageA],
        includePrevious: true
      }
    ]);
    assert.equal(v1.rulesJson, JSON.stringify(v1.rules));

    const v2 = await store.registerVisibilityPolicy({
      ...v2Fields,
      signature: await signVisibilityPolicy(v2Fields)
    });
    assert.deepEqual(
      await store.getLatestVisibilityPolicy({
        chainId,
        planId,
        planHash,
        registeredBy: alice.address.toLowerCase()
      }),
      v2
    );

    await assert.rejects(
      store.registerVisibilityPolicy({
        ...v2Fields,
        signature: await signVisibilityPolicy(v2Fields)
      }),
      (error: unknown) =>
        error instanceof RegistryEntryConflictError && error.code === "registry_entry_conflict"
    );
  });

  it("enforces monotonic version and maxVersionsPerKey atomically under concurrent writes", async () => {
    const planId = randomPlanId();
    const planHash = randomPlanId();
    const guardrails = { requireMonotonicVersion: true, maxVersionsPerKey: 2 };

    const v2Fields = visibilityPolicyFields({ planId, planHash, version: 2 });
    const v1Fields = visibilityPolicyFields({ planId, planHash, version: 1 });
    const v3Fields = visibilityPolicyFields({ planId, planHash, version: 3 });
    const v4Fields = visibilityPolicyFields({ planId, planHash, version: 4 });
    const v5Fields = visibilityPolicyFields({ planId, planHash, version: 5 });
    const bobV1Fields = visibilityPolicyFields({
      planId,
      planHash,
      version: 1,
      registeredBy: bob.address.toLowerCase()
    });

    await assert.rejects(
      store.registerVisibilityPolicy(
        { ...v2Fields, signature: await signVisibilityPolicy(v2Fields) },
        { maxVersionsPerKey: 0 }
      ),
      (error: unknown) =>
        error instanceof RegistryValidationError &&
        error.code === "registry_input_invalid" &&
        error.message.includes("maxVersionsPerKey")
    );

    const v2 = await store.registerVisibilityPolicy(
      { ...v2Fields, signature: await signVisibilityPolicy(v2Fields) },
      guardrails
    );
    assert.equal(v2.version, 2);

    await assert.rejects(
      store.registerVisibilityPolicy(
        { ...v1Fields, signature: await signVisibilityPolicy(v1Fields) },
        guardrails
      ),
      (error: unknown) =>
        error instanceof RegistryEntryConflictError &&
        error.code === "registry_entry_conflict" &&
        error.key["currentMaxVersion"] === 2
    );
    await assert.rejects(
      store.registerVisibilityPolicy(
        { ...v2Fields, signature: await signVisibilityPolicy(v2Fields) },
        guardrails
      ),
      (error: unknown) =>
        error instanceof RegistryEntryConflictError &&
        error.code === "registry_entry_conflict" &&
        error.key["currentMaxVersion"] === 2
    );

    const [v3Sig, v4Sig] = await Promise.all([
      signVisibilityPolicy(v3Fields),
      signVisibilityPolicy(v4Fields)
    ]);
    const settled = await Promise.allSettled([
      store.registerVisibilityPolicy({ ...v3Fields, signature: v3Sig }, guardrails),
      store.registerVisibilityPolicy({ ...v4Fields, signature: v4Sig }, guardrails)
    ]);
    const fulfilled = settled.filter((result) => result.status === "fulfilled");
    const rejected = settled.filter((result) => result.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    const rejectedReason = rejected[0]?.reason;
    assert.ok(
      rejectedReason instanceof RegistryEntryConflictError &&
        rejectedReason.code === "registry_entry_conflict"
    );

    await assert.rejects(
      store.registerVisibilityPolicy(
        { ...v5Fields, signature: await signVisibilityPolicy(v5Fields) },
        guardrails
      ),
      (error: unknown) =>
        error instanceof RegistryEntryConflictError &&
        error.code === "registry_entry_conflict" &&
        error.key["versionCount"] === 2 &&
        error.key["maxVersionsPerKey"] === 2
    );

    const bobV1 = await store.registerVisibilityPolicy(
      { ...bobV1Fields, signature: await signVisibilityPolicy(bobV1Fields, bob) },
      guardrails
    );
    assert.equal(bobV1.registeredBy, bob.address.toLowerCase());
    assert.equal(bobV1.version, 1);
  });

  it("serializes concurrent unguarded and guarded writes on the same key with advisory lock", async () => {
    const planId = randomPlanId();
    const planHash = randomPlanId();
    const unguardedFields = visibilityPolicyFields({ planId, planHash, version: 10 });
    const guardedFields = visibilityPolicyFields({ planId, planHash, version: 2 });
    const [unguardedSig, guardedSig] = await Promise.all([
      signVisibilityPolicy(unguardedFields),
      signVisibilityPolicy(guardedFields)
    ]);

    let notifyBeforeCommit!: () => void;
    const beforeCommit = new Promise<void>((resolve) => {
      notifyBeforeCommit = resolve;
    });
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });

    const pausedCommitPool = new Proxy(pool, {
      get(target, prop, receiver) {
        if (prop === "connect") {
          return async () => {
            const client = await target.connect();
            return new Proxy(client, {
              get(clientTarget, clientProp, clientReceiver) {
                if (clientProp === "query") {
                  return async (...args: unknown[]) => {
                    if (args[0] === "COMMIT") {
                      notifyBeforeCommit();
                      await commitGate;
                    }
                    return (clientTarget.query as (...a: unknown[]) => Promise<unknown>)(...args);
                  };
                }
                const value = Reflect.get(clientTarget, clientProp, clientReceiver);
                return typeof value === "function" ? value.bind(clientTarget) : value;
              }
            });
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
    });

    const pausedUnguardedStore = new PostgresZhixuRegistryStore({
      pool: pausedCommitPool,
      now: () => fixedNow
    });

    const unguardedPromise = pausedUnguardedStore.registerVisibilityPolicy({
      ...unguardedFields,
      signature: unguardedSig
    });
    await beforeCommit;

    let guardedSettled = false;
    const guardedPromise = store
      .registerVisibilityPolicy(
        { ...guardedFields, signature: guardedSig },
        { requireMonotonicVersion: true, maxVersionsPerKey: 1 }
      )
      .finally(() => {
        guardedSettled = true;
      });

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(guardedSettled, false);

    releaseCommit();
    const unguardedRecord = await unguardedPromise;
    assert.equal(unguardedRecord.version, 10);

    await assert.rejects(
      guardedPromise,
      (error: unknown) =>
        error instanceof RegistryEntryConflictError &&
        error.code === "registry_entry_conflict" &&
        error.key["currentMaxVersion"] === 10
    );
    assert.deepEqual(
      await store.getLatestVisibilityPolicy({
        chainId,
        planId,
        planHash,
        registeredBy: alice.address
      }),
      unguardedRecord
    );
  });

  it("rejects stale or version-capped guarded policies before invoking EIP-1271 verifier and exposes sync input validator", async () => {
    const planId = randomPlanId();
    const planHash = randomPlanId();
    const contractPublisher = "0x0000000000000000000000000000000000001274" as Address;
    const contractSignature = `0x${"cd".repeat(96)}` as Hex;
    const guardrails = { requireMonotonicVersion: true, maxVersionsPerKey: 2 };

    let verifierCalls = 0;
    const storeWithEip1271 = new PostgresZhixuRegistryStore({
      pool,
      now: () => fixedNow,
      eip1271Verifier: async ({ account }) => {
        verifierCalls += 1;
        return account.toLowerCase() === contractPublisher.toLowerCase();
      }
    });

    const v2 = visibilityPolicyFields({
      planId,
      planHash,
      version: 2,
      registeredBy: contractPublisher
    });
    const v1 = visibilityPolicyFields({
      planId,
      planHash,
      version: 1,
      registeredBy: contractPublisher
    });
    const v3 = visibilityPolicyFields({
      planId,
      planHash,
      version: 3,
      registeredBy: contractPublisher
    });
    const v4 = visibilityPolicyFields({
      planId,
      planHash,
      version: 4,
      registeredBy: contractPublisher
    });

    await storeWithEip1271.registerVisibilityPolicy(
      { ...v2, signature: contractSignature },
      guardrails
    );
    assert.equal(verifierCalls, 1);

    verifierCalls = 0;
    await assert.rejects(
      storeWithEip1271.registerVisibilityPolicy(
        { ...v1, signature: contractSignature },
        guardrails
      ),
      (error: unknown) =>
        error instanceof RegistryEntryConflictError &&
        error.code === "registry_entry_conflict" &&
        error.key["currentMaxVersion"] === 2
    );
    assert.equal(verifierCalls, 0);

    await storeWithEip1271.registerVisibilityPolicy(
      { ...v3, signature: contractSignature },
      guardrails
    );
    assert.equal(verifierCalls, 1);

    verifierCalls = 0;
    await assert.rejects(
      storeWithEip1271.registerVisibilityPolicy(
        { ...v4, signature: contractSignature },
        guardrails
      ),
      (error: unknown) =>
        error instanceof RegistryEntryConflictError &&
        error.code === "registry_entry_conflict" &&
        error.key["versionCount"] === 2 &&
        error.key["maxVersionsPerKey"] === 2
    );
    assert.equal(verifierCalls, 0);

    const validated = validateVisibilityPolicyRecordInput({
      ...v4,
      signature: contractSignature
    });
    assert.equal(validated.registeredBy, contractPublisher.toLowerCase());
    assert.equal(validated.signature, contractSignature);

    assert.throws(
      () =>
        validateVisibilityPolicyRecordInput({
          ...v4,
          rules: [
            {
              viewerStageId: randomPlanId(),
              targetStageIds: [randomPlanId()],
              viaDockId: randomPlanId()
            } as unknown as VisibilityPolicyRecordFields["rules"][number]
          ],
          signature: contractSignature
        }),
      (error: unknown) =>
        error instanceof RegistryValidationError &&
        error.code === "registry_input_invalid" &&
        error.message.includes("viaDockId")
    );
    assert.throws(
      () =>
        validateVisibilityPolicyRecordInput({
          ...v4,
          signature: "not-a-signature"
        }),
      (error: unknown) =>
        error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );
  });
});

describe("disclosure receipts", () => {
  it("verifies DisclosureRequest once when passed a matching VerifiedDisclosureRequest, rejects unverified/cross-verifier/tampered/spoofed inputs, and maps nonce and receiptId 23505 conflicts", async () => {
    const viewer = "0x0000000000000000000000000000000000001273" as Address;
    const targetSid = randomPlanId();
    const viewerSid = randomPlanId();
    const planId = randomPlanId();
    const orderId = randomPlanId();
    const nonce = randomPlanId();
    const disclosedHash = randomPlanId();
    const salt = randomPlanId();
    const signature = `0x${"ab".repeat(96)}` as Hex;
    let verifierCalls = 0;
    let approvedDigest: Hex | undefined;
    const eip1271Verifier = async ({
      account,
      digest
    }: {
      readonly account: Address;
      readonly digest: Hex;
    }) => {
      verifierCalls += 1;
      if (account.toLowerCase() !== viewer.toLowerCase()) {
        return false;
      }
      if (approvedDigest === undefined) {
        approvedDigest = digest;
        return true;
      }
      return digest === approvedDigest;
    };

    const verifiedRequest = await verifyDisclosureRequestSignature(
      {
        chainId,
        viewer,
        targetSid,
        planId,
        orderId,
        scope: "profile",
        purpose: "audit supplier",
        nonce,
        issuedAt: 1_760_000_000,
        expiresAt: 1_760_000_300
      },
      signature,
      { eip1271Verifier }
    );
    assert.equal(verifierCalls, 1);

    const storeWithVerifier = new PostgresZhixuRegistryStore({
      pool,
      now: () => fixedNow,
      eip1271Verifier
    });

    const receiptInput = {
      chainId,
      viewerAccount: viewer,
      viewerSid,
      targetSid,
      planId,
      orderId,
      scope: "profile" as const,
      purpose: "audit supplier",
      disclosedSids: [targetSid],
      disclosedHash,
      salt,
      nonce,
      issuedAt: 1_760_000_000,
      expiresAt: 1_760_000_300,
      viewerSignature: signature
    };

    const recorded = await storeWithVerifier.recordDisclosureReceipt(receiptInput, {
      verifiedRequest
    });
    assert.equal(recorded.viewerAccount, viewer);
    assert.equal(verifierCalls, 1);
    assert.deepEqual(
      await storeWithVerifier.listDisclosureReceiptsByTarget({ chainId, targetSid }),
      [recorded]
    );

    const storeWithoutEip1271 = new PostgresZhixuRegistryStore({
      pool,
      now: () => fixedNow
    });
    await assert.rejects(
      () => storeWithoutEip1271.recordDisclosureReceipt(receiptInput),
      (error: unknown) =>
        error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );
    await assert.rejects(
      () => storeWithoutEip1271.recordDisclosureReceipt(receiptInput, { verifiedRequest }),
      (error: unknown) =>
        error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );

    let otherVerifierCalls = 0;
    const storeWithOtherVerifier = new PostgresZhixuRegistryStore({
      pool,
      now: () => fixedNow,
      eip1271Verifier: async () => {
        otherVerifierCalls += 1;
        return false;
      }
    });
    await assert.rejects(
      () => storeWithOtherVerifier.recordDisclosureReceipt(receiptInput, { verifiedRequest }),
      (error: unknown) =>
        error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );
    assert.equal(otherVerifierCalls, 1);

    await assert.rejects(
      () =>
        storeWithVerifier.recordDisclosureReceipt(
          { ...receiptInput, purpose: "tampered purpose" },
          { verifiedRequest }
        ),
      (error: unknown) =>
        error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );
    const spoofed = { ...verifiedRequest } as unknown as VerifiedDisclosureRequest;
    await assert.rejects(
      () => storeWithoutEip1271.recordDisclosureReceipt(receiptInput, { verifiedRequest: spoofed }),
      (error: unknown) =>
        error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );

    await assert.rejects(
      () => storeWithVerifier.recordDisclosureReceipt(receiptInput, { verifiedRequest }),
      (error: unknown) =>
        error instanceof RegistryEntryConflictError && error.code === "registry_entry_conflict"
    );

    const collidingRequest = {
      chainId,
      viewer: bob.address,
      targetSid,
      planId,
      orderId,
      scope: "profile" as const,
      purpose: "audit supplier",
      nonce,
      issuedAt: 1_760_000_000,
      expiresAt: 1_760_000_300
    };
    const bobSig = await bob.signTypedData(buildDisclosureRequestTypedData(collidingRequest));
    await assert.rejects(
      () =>
        store.recordDisclosureReceipt({
          ...receiptInput,
          viewerAccount: bob.address,
          viewerSignature: bobSig
        }),
      (error: unknown) =>
        error instanceof RegistryEntryConflictError &&
        error.code === "registry_entry_conflict" &&
        error.message.includes("receiptId")
    );

    const zeroBytes32 = `0x${"0".repeat(64)}`;
    await assert.rejects(
      () =>
        store.recordDisclosureReceipt({
          ...receiptInput,
          viewerSid: zeroBytes32,
          nonce: randomPlanId()
        }),
      (error: unknown) =>
        error instanceof RegistryValidationError &&
        error.code === "registry_input_invalid" &&
        error.message.includes("viewerSid")
    );
    await assert.rejects(
      () =>
        store.listLatestSupplierProfiles({
          chainId,
          region: "x".repeat(2049)
        }),
      (error: unknown) =>
        error instanceof RegistryValidationError &&
        error.code === "registry_input_invalid" &&
        error.message.includes("region")
    );
    await assert.rejects(
      () =>
        store.recordDisclosureReceipt({
          ...receiptInput,
          scope: "proof_pack" as unknown as "profile",
          nonce: randomPlanId()
        }),
      (error: unknown) =>
        error instanceof RegistryValidationError &&
        error.code === "registry_input_invalid" &&
        error.message.includes("scope")
    );
    await assert.rejects(
      () =>
        store.markReceiptsAnchored({
          chainId,
          anchorRoot: randomPlanId(),
          anchorer: ZERO_ADDRESS,
          entries: [{ receiptId: recorded.receiptId, merkleProof: [] }]
        }),
      (error: unknown) =>
        error instanceof RegistryValidationError &&
        error.code === "registry_input_invalid" &&
        error.message.includes("anchorer")
    );
    await assert.rejects(
      () =>
        store.markReceiptsAnchored({
          chainId,
          anchorRoot: randomPlanId(),
          anchorer: carol.address,
          anchorTxHash: zeroBytes32,
          entries: [{ receiptId: recorded.receiptId, merkleProof: [] }]
        }),
      (error: unknown) =>
        error instanceof RegistryValidationError &&
        error.code === "registry_input_invalid" &&
        error.message.includes("anchorTxHash")
    );
    await assert.rejects(
      () =>
        store.markReceiptsAnchored({
          chainId,
          anchorRoot: randomPlanId(),
          anchorer: carol.address,
          entries: [
            {
              receiptId: recorded.receiptId,
              merkleProof: Array.from({ length: 1_000 }, () => randomPlanId())
            }
          ]
        }),
      (error: unknown) =>
        error instanceof RegistryValidationError &&
        error.code === "registry_input_invalid" &&
        error.message.includes("merkleProof")
    );

    await assert.rejects(
      () =>
        store.markReceiptsAnchored({
          chainId,
          anchorRoot: randomPlanId(),
          anchorer: carol.address,
          entries: [{ receiptId: zeroBytes32, merkleProof: [] }]
        }),
      (error: unknown) =>
        error instanceof RegistryValidationError &&
        error.code === "registry_input_invalid" &&
        error.message.includes("receiptId")
    );
    await assert.rejects(
      () =>
        store.markReceiptsAnchored({
          chainId,
          anchorRoot: randomPlanId(),
          anchorer: carol.address,
          entries: [
            { receiptId: recorded.receiptId, merkleProof: [randomPlanId()] },
            {
              receiptId: `0x${recorded.receiptId.slice(2).toUpperCase()}`,
              merkleProof: [randomPlanId()]
            }
          ]
        }),
      (error: unknown) =>
        error instanceof RegistryValidationError &&
        error.code === "registry_input_invalid" &&
        error.message.includes("receiptId")
    );

    const firstAnchorRoot = randomPlanId();
    const firstProof = [randomPlanId()];
    const anchoredWithoutTxHash = await store.markReceiptsAnchored({
      chainId,
      anchorRoot: firstAnchorRoot,
      anchorer: carol.address,
      entries: [{ receiptId: recorded.receiptId, merkleProof: firstProof }]
    });
    assert.equal(anchoredWithoutTxHash, 1);
    const fetchedAnchored = await store.listDisclosureReceiptsByTarget({ chainId, targetSid });
    assert.equal(fetchedAnchored[0]?.anchorTxHash, undefined);
    assert.equal(fetchedAnchored[0]?.anchorer, carol.address.toLowerCase());
    assert.equal(fetchedAnchored[0]?.anchorRoot, firstAnchorRoot);
    assert.deepEqual(fetchedAnchored[0]?.merkleProof, firstProof);

    const secondAttempt = await store.markReceiptsAnchored({
      chainId,
      anchorRoot: randomPlanId(),
      anchorer: bob.address,
      anchorTxHash: randomPlanId(),
      entries: [{ receiptId: recorded.receiptId, merkleProof: [randomPlanId()] }]
    });
    assert.equal(secondAttempt, 0);
    const fetchedAfterSecond = await store.listDisclosureReceiptsByTarget({ chainId, targetSid });
    assert.equal(fetchedAfterSecond[0]?.anchorRoot, firstAnchorRoot);
    assert.equal(fetchedAfterSecond[0]?.anchorer, carol.address.toLowerCase());
    assert.equal(fetchedAfterSecond[0]?.anchorTxHash, undefined);
    assert.deepEqual(fetchedAfterSecond[0]?.merkleProof, firstProof);

    await assert.rejects(
      pool.query(
        `UPDATE zhixu_registry_disclosure_receipts
         SET anchorer = $1
         WHERE chain_id = $2 AND receipt_id = $3`,
        [ZERO_ADDRESS, chainId, recorded.receiptId]
      ),
      (error: unknown) =>
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { readonly code?: unknown }).code === "23514"
    );
    await assert.rejects(
      pool.query(
        `UPDATE zhixu_registry_disclosure_receipts
         SET anchorer = NULL
         WHERE chain_id = $1 AND receipt_id = $2`,
        [chainId, recorded.receiptId]
      ),
      (error: unknown) =>
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { readonly code?: unknown }).code === "23514"
    );
  });
});

function zhixuFields(overrides: Partial<ZhixuRecordFields> = {}): ZhixuRecordFields {
  return {
    chainId,
    planId: randomPlanId(),
    planHash: randomPlanId(),
    version: 1,
    displayName: "Demo Zhixu",
    regions: ["cn-east"],
    categories: ["trade"],
    capabilities: ["settlement"],
    descriptorUri: "ipfs://zhixu-descriptor",
    descriptorHash: `0x${"aa".repeat(32)}`,
    registeredBy: alice.address.toLowerCase(),
    ...overrides
  };
}

function zhixuAttestationFields(
  overrides: Partial<ZhixuAttestationRecordFields> = {}
): ZhixuAttestationRecordFields {
  return {
    chainId,
    planId: randomPlanId(),
    planHash: randomPlanId(),
    descriptorHash: `0x${"aa".repeat(32)}`,
    version: 1,
    attesterName: "KYZ Auditor Alpha",
    level: "L2",
    status: "attested",
    attestedAt: "2026-05-01T00:00:00.000Z",
    expiresAt: "2027-05-01T00:00:00.000Z",
    proofHash: `0x${"dd".repeat(32)}`,
    proofUri: "ipfs://kyz-proof",
    attesterAccount: alice.address.toLowerCase(),
    ...overrides
  };
}

function supplierProfileFields(
  overrides: Partial<SupplierProfileRecordFields> = {}
): SupplierProfileRecordFields {
  return {
    chainId,
    sid: randomPlanId(),
    version: 1,
    entityType: "organization",
    displayName: "Acme Supplier",
    regions: ["cn-east"],
    categories: ["logistics"],
    capabilities: ["cold-chain"],
    metadataUri: "ipfs://supplier-profile",
    registeredBy: alice.address.toLowerCase(),
    ...overrides
  };
}

function supplierKybFields(
  overrides: Partial<SupplierKybAttestationRecordFields> = {}
): SupplierKybAttestationRecordFields {
  return {
    chainId,
    sid: randomPlanId(),
    version: 1,
    registrarName: "Registrar Alpha",
    level: "L2",
    status: "attested",
    attestedAt: "2026-05-01T00:00:00.000Z",
    expiresAt: "2027-05-01T00:00:00.000Z",
    proofHash: `0x${"cc".repeat(32)}`,
    proofUri: "ipfs://kyb-proof",
    registrarAccount: alice.address.toLowerCase(),
    ...overrides
  };
}

function recordLookupKey(fields: ZhixuRecordFields): {
  readonly chainId: number;
  readonly planId: string;
  readonly planHash: string;
  readonly registeredBy: string;
} {
  return {
    chainId: fields.chainId,
    planId: fields.planId,
    planHash: fields.planHash,
    registeredBy: fields.registeredBy
  };
}

function randomPlanId(): Hex {
  return `0x${randomBytes(32).toString("hex")}`;
}

async function signZhixu(fields: ZhixuRecordFields, account = alice): Promise<Hex> {
  return await account.signTypedData(buildZhixuRecordTypedData(fields));
}

async function signZhixuAttestation(
  fields: ZhixuAttestationRecordFields,
  account = alice
): Promise<Hex> {
  return await account.signTypedData(buildZhixuAttestationRecordTypedData(fields));
}

async function signSupplierProfile(
  fields: SupplierProfileRecordFields,
  account = alice
): Promise<Hex> {
  return await account.signTypedData(buildSupplierProfileRecordTypedData(fields));
}

async function signSupplierKyb(
  fields: SupplierKybAttestationRecordFields,
  account = alice
): Promise<Hex> {
  return await account.signTypedData(buildSupplierKybAttestationRecordTypedData(fields));
}

function visibilityPolicyFields(
  overrides: Partial<VisibilityPolicyRecordFields> = {}
): VisibilityPolicyRecordFields {
  return {
    chainId,
    planId: randomPlanId(),
    planHash: randomPlanId(),
    version: 1,
    rules: [
      {
        viewerStageId: randomPlanId(),
        targetStageIds: [randomPlanId()]
      }
    ],
    registeredBy: alice.address.toLowerCase(),
    ...overrides
  };
}

async function signVisibilityPolicy(
  fields: VisibilityPolicyRecordFields,
  account = alice
): Promise<Hex> {
  return await account.signTypedData(buildVisibilityPolicyRecordTypedData(fields));
}
