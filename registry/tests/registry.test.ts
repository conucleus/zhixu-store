// Registry behavior: signed append-only ZhixuRecord, SupplierProfileRecord, and SupplierKybAttestationRecord.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Client, Pool } from "pg";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  PostgresZhixuRegistryStore,
  RegistryEntryConflictError,
  RegistrySignatureError,
  RegistryStorageError,
  RegistryValidationError,
  REGISTRY_MAX_LIST_ITEMS,
  REGISTRY_MAX_QUERY_LIMIT,
  REGISTRY_MAX_QUERY_REGISTRAR_ACCOUNTS,
  REGISTRY_MAX_QUERY_SIDS,
  REGISTRY_MAX_TEXT_BYTES,
  runRegistryMigrations,
  type SupplierKybAttestationRecordFields,
  type SupplierProfileRecordFields,
  type VisibilityPolicyRecordFields,
  type ZhixuRecordFields
} from "@uvp-eth/zhixu-registry";
import {
  buildSupplierKybAttestationRecordTypedData,
  buildSupplierProfileRecordTypedData,
  buildVisibilityPolicyRecordTypedData,
  buildZhixuRecordTypedData
} from "@uvp-eth/protocol-bindings";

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
  it("registers and reads a signed zhixu record", async () => {
    const fields = zhixuFields();
    const signature = await signZhixu(fields);

    const record = await store.registerZhixuRecord({ ...fields, signature });

    assert.equal(record.createdAt, fixedNow.toISOString());
    assert.equal(record.signature, signature.toLowerCase());
    assert.deepEqual(await store.getZhixuRecord(recordKey(fields)), record);
    assert.deepEqual(Object.keys(record).sort(), [
      "chainId",
      "createdAt",
      "descriptorHash",
      "descriptorUri",
      "planHash",
      "planId",
      "registeredBy",
      "schemaHash",
      "signature",
      "version"
    ]);
  });

  it("registers records from any wallet (permissionless, no endorsement state)", async () => {
    const aliceFields = zhixuFields({ registeredBy: alice.address.toLowerCase(), descriptorUri: "ipfs://alice" });
    const bobFields = zhixuFields({ registeredBy: bob.address.toLowerCase(), descriptorUri: "ipfs://bob" });

    const aliceRecord = await store.registerZhixuRecord({ ...aliceFields, signature: await signZhixu(aliceFields) });
    const bobRecord = await store.registerZhixuRecord({ ...bobFields, signature: await signZhixu(bobFields, bob) });

    assert.equal(aliceRecord.registeredBy, alice.address.toLowerCase());
    assert.equal(bobRecord.registeredBy, bob.address.toLowerCase());
  });

  it("keeps the plan key open to every publisher instead of letting one wallet squat it", async () => {
    const plan = zhixuFields();
    const competing = zhixuFields({
      planId: plan.planId,
      planHash: plan.planHash,
      registeredBy: bob.address.toLowerCase(),
      descriptorUri: "ipfs://bob-description"
    });

    const first = await store.registerZhixuRecord({ ...plan, signature: await signZhixu(plan) });
    const second = await store.registerZhixuRecord({ ...competing, signature: await signZhixu(competing, bob) });

    assert.equal(first.registeredBy, alice.address.toLowerCase());
    assert.equal(second.registeredBy, bob.address.toLowerCase());
    assert.equal((await store.getZhixuRecord(recordKey(plan)))?.descriptorUri, plan.descriptorUri);
    assert.equal((await store.getZhixuRecord(recordKey(competing)))?.descriptorUri, "ipfs://bob-description");
  });

  it("rejects a descriptor payload above the bounded text length before writing", async () => {
    const fields = zhixuFields({
      descriptorUri: `ipfs://${"a".repeat(REGISTRY_MAX_TEXT_BYTES)}`
    });

    await assert.rejects(
      store.registerZhixuRecord({ ...fields, signature: await signZhixu(fields) }),
      (error: unknown) => error instanceof RegistryValidationError && error.code === "registry_input_invalid"
    );
    assert.equal(await store.getZhixuRecord(recordKey(fields)), undefined);
  });

  it("rejects a signature from a wallet other than registeredBy", async () => {
    const fields = zhixuFields({ registeredBy: alice.address.toLowerCase() });
    const signature = await signZhixu(fields, bob);

    await assert.rejects(
      store.registerZhixuRecord({ ...fields, signature }),
      (error: unknown) => error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );
    assert.equal(await store.getZhixuRecord(recordKey(fields)), undefined);
  });

  it("rejects a record tampered after signing", async () => {
    const fields = zhixuFields();
    const signature = await signZhixu(fields);
    const tampered: ZhixuRecordFields = { ...fields, descriptorUri: "ipfs://tampered" };

    await assert.rejects(
      store.registerZhixuRecord({ ...tampered, signature }),
      (error: unknown) => error instanceof RegistrySignatureError
    );
    assert.equal(await store.getZhixuRecord(recordKey(fields)), undefined);
  });

  it("rejects a duplicate registration and keeps the first record immutable", async () => {
    const fields = zhixuFields();
    const record = await store.registerZhixuRecord({ ...fields, signature: await signZhixu(fields) });
    const conflicting = { ...fields, descriptorUri: "ipfs://later-description" };

    await assert.rejects(
      store.registerZhixuRecord({ ...conflicting, signature: await signZhixu(conflicting) }),
      (error: unknown) => error instanceof RegistryEntryConflictError && error.code === "registry_entry_conflict"
    );
    assert.deepEqual(await store.getZhixuRecord(recordKey(fields)), record);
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
      assert.deepEqual(combined, [
        "0001_registry.sql",
        "0002_supplier_records.sql",
        "0003_disclosure_receipts.sql",
        "0004_eip1271_signatures.sql"
      ]);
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
});

describe("visibility policies", () => {
  it("appends signed visibility policy versions, returns latest with parsed rules, and rejects bad signature or duplicate version", async () => {
    const planId = randomPlanId();
    const planHash = randomPlanId();
    const viewerStageId = randomPlanId();
    const targetStageA = randomPlanId();
    const targetStageB = randomPlanId();
    const dockId = randomPlanId();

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
          viaDockId: dockId,
          dockDirection: "incoming"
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
});

function zhixuFields(overrides: Partial<ZhixuRecordFields> = {}): ZhixuRecordFields {
  return {
    chainId,
    planId: randomPlanId(),
    planHash: randomPlanId(),
    descriptorUri: "ipfs://zhixu-descriptor",
    descriptorHash: `0x${"aa".repeat(32)}`,
    schemaHash: `0x${"bb".repeat(32)}`,
    version: "1.0.0",
    registeredBy: alice.address.toLowerCase(),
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

function recordKey(fields: ZhixuRecordFields): { readonly chainId: number; readonly planId: string; readonly planHash: string; readonly registeredBy: string } {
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
