// Postgres-backed registry: verifies wallet signatures, then appends immutable rows per key.

import type {
  AttestationStatus,
  DisclosureScope,
  SupplierProfileEntityType,
  SupplierProfileVisibility,
  VisibilityPolicyRule
} from "@uvp-eth/store-spec";
import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import type { Address, Hex } from "viem";
import {
  normalizeDisclosureReceiptRecordInput,
  normalizeListDisclosureReceiptsQuery,
  normalizeListLatestSupplierProfilesQuery,
  normalizeListLatestZhixuRecordsQuery,
  normalizeListStoreSupplierSidsQuery,
  normalizeListSupplierKybAttestationsQuery,
  normalizeListUnanchoredDisclosureReceiptsQuery,
  normalizeListZhixuAttestationsQuery,
  normalizeMarkDisclosureReceiptsAnchoredInput,
  normalizeMarkDisclosureReceiptsPendingAnchorInput,
  normalizeRecordPendingAnchorTxHashInput,
  normalizeRegisterVisibilityPolicyOptions,
  normalizeSupplierKybAttestationRecordFields,
  normalizeSupplierProfileLookupKey,
  normalizeSupplierProfileRecordFields,
  normalizeVisibilityPolicyLookupKey,
  normalizeZhixuAttestationRecordFields,
  normalizeZhixuRecordFields,
  normalizeZhixuRecordLookupKey,
  requireSignature,
  validateVisibilityPolicyRecordInput
} from "../canonical.js";
import {
  RegistryEntryConflictError,
  RegistrySignatureError,
  RegistryStorageError,
  RegistryValidationError
} from "../errors.js";
import type {
  DisclosureReceiptRecord,
  DisclosureReceiptRecordInput,
  ListDisclosureReceiptsQuery,
  ListLatestSupplierProfilesQuery,
  ListLatestZhixuRecordsQuery,
  ListStoreSupplierSidsQuery,
  ListSupplierKybAttestationsQuery,
  ListUnanchoredDisclosureReceiptsQuery,
  ListZhixuAttestationsQuery,
  MarkDisclosureReceiptsAnchoredInput,
  MarkDisclosureReceiptsPendingAnchorInput,
  PendingDisclosureAnchorBatch,
  RecordPendingAnchorTxHashInput,
  SignedSupplierKybAttestationRecordInput,
  SignedSupplierProfileRecordInput,
  SignedVisibilityPolicyRecordInput,
  SignedZhixuAttestationRecordInput,
  SignedZhixuRecordInput,
  StoreSupplierSidsPage,
  SupplierKybAttestationRecord,
  SupplierProfileLookupKey,
  SupplierProfileRecord,
  VisibilityPolicyLookupKey,
  VisibilityPolicyRecord,
  ZhixuAttestationRecord,
  ZhixuRecord,
  ZhixuRecordLookupKey
} from "../types.js";
import {
  assertSupplierKybAttestationRecordSignature,
  assertSupplierProfileRecordSignature,
  assertVisibilityPolicyRecordSignature,
  assertZhixuAttestationSignature,
  assertZhixuRecordSignature,
  matchesVerifiedDisclosureRequest,
  verifyDisclosureRequestSignature,
  type Eip1271SignatureVerifier,
  type VerifiedDisclosureRequest
} from "../verify.js";

const ZHIXU_RECORD_COLUMNS = [
  "chain_id",
  "plan_id",
  "plan_hash",
  "version",
  "display_name",
  "regions",
  "categories",
  "capabilities",
  "descriptor_uri",
  "descriptor_hash",
  "registered_by",
  "signature",
  "created_at"
].join(", ");

const ZHIXU_ATTESTATION_COLUMNS = [
  "chain_id",
  "plan_id",
  "plan_hash",
  "descriptor_hash",
  "version",
  "attester_sid",
  "attester_name",
  "level",
  "status",
  "attested_at",
  "expires_at",
  "proof_hash",
  "proof_uri",
  "attester_account",
  "signature",
  "created_at"
].join(", ");

const SUPPLIER_PROFILE_COLUMNS = [
  "chain_id",
  "sid",
  "version",
  "entity_type",
  "display_name",
  "regions",
  "categories",
  "capabilities",
  "owner_sid",
  "code_audit_uri",
  "metadata_uri",
  "visibility",
  "registered_by",
  "signature",
  "created_at"
].join(", ");

const SUPPLIER_KYB_ATTESTATION_COLUMNS = [
  "chain_id",
  "sid",
  "version",
  "registrar_sid",
  "registrar_name",
  "level",
  "status",
  "attested_at",
  "expires_at",
  "proof_hash",
  "proof_uri",
  "registrar_account",
  "signature",
  "created_at"
].join(", ");

const VISIBILITY_POLICY_COLUMNS = [
  "chain_id",
  "plan_id",
  "plan_hash",
  "version",
  "rules_json",
  "registered_by",
  "signature",
  "created_at"
].join(", ");

const VISIBILITY_POLICY_STATS_SQL = `SELECT MAX(version) AS max_version, COUNT(*)::bigint AS version_count
 FROM zhixu_registry_visibility_policies
 WHERE chain_id = $1 AND plan_id = $2 AND plan_hash = $3 AND registered_by = $4`;

const DISCLOSURE_RECEIPT_COLUMNS = [
  "receipt_id",
  "chain_id",
  "viewer_account",
  "viewer_sid",
  "target_sid",
  "disclosed_sids",
  "plan_id",
  "order_id",
  "scope",
  "purpose",
  "disclosed_hash",
  "salt",
  "nonce",
  "issued_at",
  "expires_at",
  "viewer_signature",
  "policy_version",
  "as_of_block",
  "commitment_tx_hash",
  "anchor_root",
  "anchorer",
  "anchor_tx_hash",
  "merkle_proof_json",
  "created_at"
].join(", ");

interface ZhixuRecordRow extends QueryResultRow {
  readonly chain_id: string;
  readonly plan_id: string;
  readonly plan_hash: string;
  readonly version: string;
  readonly display_name: string;
  readonly regions: readonly string[];
  readonly categories: readonly string[];
  readonly capabilities: readonly string[];
  readonly descriptor_uri: string | null;
  readonly descriptor_hash: string;
  readonly registered_by: string;
  readonly signature: string;
  readonly created_at: Date;
}

interface ZhixuAttestationRow extends QueryResultRow {
  readonly chain_id: string;
  readonly plan_id: string;
  readonly plan_hash: string;
  readonly descriptor_hash: string;
  readonly version: string;
  readonly attester_sid: string;
  readonly attester_name: string;
  readonly level: string;
  readonly status: AttestationStatus;
  readonly attested_at: string;
  readonly expires_at: string | null;
  readonly proof_hash: string;
  readonly proof_uri: string | null;
  readonly attester_account: string;
  readonly signature: string;
  readonly created_at: Date;
}

interface SupplierProfileRow extends QueryResultRow {
  readonly chain_id: string;
  readonly sid: string;
  readonly version: string;
  readonly entity_type: SupplierProfileEntityType;
  readonly display_name: string;
  readonly regions: readonly string[];
  readonly categories: readonly string[];
  readonly capabilities: readonly string[];
  readonly owner_sid: string;
  readonly code_audit_uri: string | null;
  readonly metadata_uri: string | null;
  readonly visibility: SupplierProfileVisibility;
  readonly registered_by: string;
  readonly signature: string;
  readonly created_at: Date;
}

interface SupplierKybAttestationRow extends QueryResultRow {
  readonly chain_id: string;
  readonly sid: string;
  readonly version: string;
  readonly registrar_sid: string;
  readonly registrar_name: string;
  readonly level: string;
  readonly status: AttestationStatus;
  readonly attested_at: string;
  readonly expires_at: string | null;
  readonly proof_hash: string;
  readonly proof_uri: string | null;
  readonly registrar_account: string;
  readonly signature: string;
  readonly created_at: Date;
}

interface VisibilityPolicyRow extends QueryResultRow {
  readonly chain_id: string;
  readonly plan_id: string;
  readonly plan_hash: string;
  readonly version: string;
  readonly rules_json: string;
  readonly registered_by: string;
  readonly signature: string;
  readonly created_at: Date;
}

interface VisibilityPolicyStatsRow extends QueryResultRow {
  readonly max_version: string | null;
  readonly version_count: string;
}

interface DisclosureReceiptRow extends QueryResultRow {
  readonly receipt_id: string;
  readonly chain_id: string;
  readonly viewer_account: string;
  readonly viewer_sid: string;
  readonly target_sid: string;
  readonly disclosed_sids: readonly string[];
  readonly plan_id: string;
  readonly order_id: string;
  readonly scope: DisclosureScope;
  readonly purpose: string;
  readonly disclosed_hash: string;
  readonly salt: string;
  readonly nonce: string;
  readonly issued_at: string;
  readonly expires_at: string;
  readonly viewer_signature: string;
  readonly policy_version: string | null;
  readonly as_of_block: string | null;
  readonly commitment_tx_hash: string | null;
  readonly anchor_root: string | null;
  readonly anchorer: string | null;
  readonly anchor_tx_hash: string | null;
  readonly merkle_proof_json: string | null;
  readonly created_at: Date;
}

export interface RegisterVisibilityPolicyOptions {
  readonly requireMonotonicVersion?: boolean;
  readonly maxVersionsPerKey?: number;
}

export interface RecordDisclosureReceiptOptions {
  readonly verifiedRequest?: VerifiedDisclosureRequest;
}

export interface PostgresZhixuRegistryStoreOptions {
  readonly pool: Pool;
  readonly now?: () => Date;
  readonly eip1271Verifier?: Eip1271SignatureVerifier | undefined;
}

export class PostgresZhixuRegistryStore {
  readonly #pool: Pool;
  readonly #now: () => Date;
  readonly #eip1271Verifier?: Eip1271SignatureVerifier | undefined;

  constructor(options: PostgresZhixuRegistryStoreOptions) {
    this.#pool = options.pool;
    this.#now = options.now ?? (() => new Date());
    this.#eip1271Verifier = options.eip1271Verifier;
  }

  async #query<T extends QueryResultRow>(
    operation: string,
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<T>> {
    try {
      return await this.#pool.query<T>(text, values);
    } catch (error) {
      throw wrapPostgresError(operation, error);
    }
  }

  async #withTransaction<T>(
    operation: string,
    run: (client: PoolClient) => Promise<T>
  ): Promise<T> {
    let client: PoolClient;
    try {
      client = await this.#pool.connect();
    } catch (error) {
      throw wrapPostgresError(operation, error);
    }
    let destroy = false;
    try {
      let begun = false;
      try {
        await client.query("BEGIN");
        begun = true;
        const value = await run(client);
        await client.query("COMMIT");
        return value;
      } catch (error) {
        if (!begun) {
          destroy = true;
        } else {
          try {
            await client.query("ROLLBACK");
          } catch {
            destroy = true;
          }
        }
        if (
          error instanceof RegistryEntryConflictError ||
          error instanceof RegistryValidationError ||
          error instanceof RegistrySignatureError ||
          error instanceof RegistryStorageError
        ) {
          throw error;
        }
        throw wrapPostgresError(operation, error);
      }
    } finally {
      client.release(destroy);
    }
  }

  async registerZhixuRecord(input: SignedZhixuRecordInput): Promise<ZhixuRecord> {
    const fields = normalizeZhixuRecordFields(input);
    const signature = requireSignature(input.signature);
    await assertZhixuRecordSignature(fields, signature, {
      eip1271Verifier: this.#eip1271Verifier
    });

    const result = await this.#query<ZhixuRecordRow>(
      "registerZhixuRecord",
      `INSERT INTO zhixu_registry_zhixu_records (${ZHIXU_RECORD_COLUMNS})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (chain_id, plan_id, plan_hash, registered_by, version) DO NOTHING
       RETURNING ${ZHIXU_RECORD_COLUMNS}`,
      [
        fields.chainId,
        fields.planId,
        fields.planHash,
        fields.version,
        fields.displayName,
        fields.regions,
        fields.categories,
        fields.capabilities,
        fields.descriptorUri ?? null,
        fields.descriptorHash,
        fields.registeredBy,
        signature,
        this.#now().toISOString()
      ]
    );
    const row = result.rows[0];
    if (!row) {
      throw new RegistryEntryConflictError(
        "zhixu record already exists for this chainId/planId/planHash/registeredBy/version",
        {
          chainId: fields.chainId,
          planId: fields.planId,
          planHash: fields.planHash,
          registeredBy: fields.registeredBy,
          version: fields.version
        }
      );
    }
    return zhixuRecordFromRow(row);
  }

  async getLatestZhixuRecord(key: ZhixuRecordLookupKey): Promise<ZhixuRecord | undefined> {
    const normalized = normalizeZhixuRecordLookupKey(key);
    const params: unknown[] = [normalized.chainId, normalized.planId, normalized.planHash];
    const conditions = ["chain_id = $1", "plan_id = $2", "plan_hash = $3"];
    if (normalized.registeredBy !== undefined) {
      params.push(normalized.registeredBy);
      conditions.push(`registered_by = $${params.length}`);
    }
    const result = await this.#query<ZhixuRecordRow>(
      "getLatestZhixuRecord",
      `SELECT ${ZHIXU_RECORD_COLUMNS} FROM zhixu_registry_zhixu_records
       WHERE ${conditions.join(" AND ")}
       ORDER BY version DESC, registered_by ASC
       LIMIT 1`,
      params
    );
    const row = result.rows[0];
    return row ? zhixuRecordFromRow(row) : undefined;
  }

  async listLatestZhixuRecords(
    query: ListLatestZhixuRecordsQuery
  ): Promise<readonly ZhixuRecord[]> {
    const normalized = normalizeListLatestZhixuRecordsQuery(query);
    const params: unknown[] = [normalized.chainId];
    const innerConditions = ["chain_id = $1"];
    if (normalized.planIds !== undefined) {
      params.push(normalized.planIds);
      innerConditions.push(`plan_id = ANY($${params.length}::text[])`);
    }
    if (normalized.registeredBy !== undefined) {
      params.push(normalized.registeredBy);
      innerConditions.push(`registered_by = $${params.length}`);
    }
    if (normalized.registeredByByPlanKey !== undefined) {
      const targetPlanIds: string[] = [];
      const targetPlanHashes: string[] = [];
      const targetAddresses: string[] = [];
      for (const [planKey, address] of normalized.registeredByByPlanKey.entries()) {
        const [planId, planHash] = planKey.split(":") as [string, string];
        targetPlanIds.push(planId);
        targetPlanHashes.push(planHash);
        targetAddresses.push(address);
      }
      params.push(targetPlanIds);
      const planIdsParam = params.length;
      params.push(targetPlanHashes);
      const planHashesParam = params.length;
      params.push(targetAddresses);
      const addressesParam = params.length;
      innerConditions.push(
        `(plan_id, plan_hash, registered_by) IN (SELECT * FROM unnest($${planIdsParam}::text[], $${planHashesParam}::text[], $${addressesParam}::text[]))`
      );
    }

    const outerConditions: string[] = [];
    if (normalized.region !== undefined) {
      params.push(normalized.region);
      outerConditions.push(`latest.regions @> ARRAY[$${params.length}]::text[]`);
    }
    if (normalized.category !== undefined) {
      params.push(normalized.category);
      outerConditions.push(`latest.categories @> ARRAY[$${params.length}]::text[]`);
    }
    if (normalized.capability !== undefined) {
      params.push(normalized.capability);
      outerConditions.push(`latest.capabilities @> ARRAY[$${params.length}]::text[]`);
    }

    params.push(normalized.limit);
    const limitParam = params.length;

    const outerWhere =
      outerConditions.length > 0 ? `WHERE ${outerConditions.join(" AND ")}` : "";
    const result = await this.#query<ZhixuRecordRow>(
      "listLatestZhixuRecords",
      `SELECT ${ZHIXU_RECORD_COLUMNS} FROM (
         SELECT DISTINCT ON (plan_id, plan_hash, registered_by) ${ZHIXU_RECORD_COLUMNS}
         FROM zhixu_registry_zhixu_records
         WHERE ${innerConditions.join(" AND ")}
         ORDER BY plan_id ASC, plan_hash ASC, registered_by ASC, version DESC
       ) AS latest
       ${outerWhere}
       ORDER BY latest.plan_id ASC, latest.plan_hash ASC, latest.registered_by ASC
       LIMIT $${limitParam}`,
      params
    );
    return result.rows.map(zhixuRecordFromRow);
  }

  async registerZhixuAttestation(
    input: SignedZhixuAttestationRecordInput
  ): Promise<ZhixuAttestationRecord> {
    const fields = normalizeZhixuAttestationRecordFields(input);
    const signature = requireSignature(input.signature);
    await assertZhixuAttestationSignature(fields, signature, {
      eip1271Verifier: this.#eip1271Verifier
    });

    const result = await this.#query<ZhixuAttestationRow>(
      "registerZhixuAttestation",
      `INSERT INTO zhixu_registry_zhixu_attestations (${ZHIXU_ATTESTATION_COLUMNS}, attested_at_ts)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       ON CONFLICT (chain_id, plan_id, plan_hash, attester_account, version) DO NOTHING
       RETURNING ${ZHIXU_ATTESTATION_COLUMNS}`,
      [
        fields.chainId,
        fields.planId,
        fields.planHash,
        fields.descriptorHash,
        fields.version,
        fields.attesterSid,
        fields.attesterName,
        fields.level,
        fields.status,
        fields.attestedAt,
        fields.expiresAt ?? null,
        fields.proofHash,
        fields.proofUri ?? null,
        fields.attesterAccount,
        signature,
        this.#now().toISOString(),
        fields.attestedAt
      ]
    );
    const row = result.rows[0];
    if (!row) {
      throw new RegistryEntryConflictError(
        "zhixu attestation record already exists for this chainId/planId/planHash/attesterAccount/version",
        {
          chainId: fields.chainId,
          planId: fields.planId,
          planHash: fields.planHash,
          attesterAccount: fields.attesterAccount,
          version: fields.version
        }
      );
    }
    return zhixuAttestationFromRow(row);
  }

  async listZhixuAttestations(
    query: ListZhixuAttestationsQuery
  ): Promise<readonly ZhixuAttestationRecord[]> {
    const normalized = normalizeListZhixuAttestationsQuery(query);
    const params: unknown[] = [normalized.chainId];
    const conditions = ["chain_id = $1"];
    if (normalized.planId !== undefined) {
      params.push(normalized.planId);
      conditions.push(`plan_id = $${params.length}`);
    }
    if (normalized.planIds !== undefined) {
      params.push(normalized.planIds);
      conditions.push(`plan_id = ANY($${params.length}::text[])`);
    }
    if (normalized.planHash !== undefined) {
      params.push(normalized.planHash);
      conditions.push(`plan_hash = $${params.length}`);
    }
    if (normalized.attesterAccounts !== undefined) {
      params.push(normalized.attesterAccounts);
      conditions.push(`attester_account = ANY($${params.length}::text[])`);
    }
    if (normalized.asOf !== undefined) {
      params.push(normalized.asOf);
      conditions.push(`attested_at_ts <= $${params.length}`);
    }
    params.push(normalized.limit);
    const limitParam = params.length;
    const sql = normalized.latestPerPair
      ? `SELECT DISTINCT ON (plan_id, plan_hash, attester_account) ${ZHIXU_ATTESTATION_COLUMNS}
         FROM zhixu_registry_zhixu_attestations
         WHERE ${conditions.join(" AND ")}
         ORDER BY plan_id ASC, plan_hash ASC, attester_account ASC, version DESC
         LIMIT $${limitParam}`
      : `SELECT ${ZHIXU_ATTESTATION_COLUMNS} FROM zhixu_registry_zhixu_attestations
         WHERE ${conditions.join(" AND ")}
         ORDER BY plan_id ASC, plan_hash ASC, attester_account ASC, version ASC
         LIMIT $${limitParam}`;
    const result = await this.#query<ZhixuAttestationRow>("listZhixuAttestations", sql, params);
    return result.rows.map(zhixuAttestationFromRow);
  }

  async registerSupplierProfile(
    input: SignedSupplierProfileRecordInput
  ): Promise<SupplierProfileRecord> {
    const fields = normalizeSupplierProfileRecordFields(input);
    const signature = requireSignature(input.signature);
    await assertSupplierProfileRecordSignature(fields, signature, {
      eip1271Verifier: this.#eip1271Verifier
    });

    const result = await this.#query<SupplierProfileRow>(
      "registerSupplierProfile",
      `INSERT INTO zhixu_registry_supplier_profiles (${SUPPLIER_PROFILE_COLUMNS})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT (chain_id, sid, registered_by, version) DO NOTHING
       RETURNING ${SUPPLIER_PROFILE_COLUMNS}`,
      [
        fields.chainId,
        fields.sid,
        fields.version,
        fields.entityType,
        fields.displayName,
        fields.regions,
        fields.categories,
        fields.capabilities,
        fields.ownerSid,
        fields.codeAuditUri ?? null,
        fields.metadataUri ?? null,
        fields.visibility,
        fields.registeredBy,
        signature,
        this.#now().toISOString()
      ]
    );
    const row = result.rows[0];
    if (!row) {
      throw new RegistryEntryConflictError(
        "supplier profile record already exists for this chainId/sid/registeredBy/version",
        {
          chainId: fields.chainId,
          sid: fields.sid,
          registeredBy: fields.registeredBy,
          version: fields.version
        }
      );
    }
    return supplierProfileFromRow(row);
  }

  async getLatestSupplierProfile(
    key: SupplierProfileLookupKey
  ): Promise<SupplierProfileRecord | undefined> {
    const normalized = normalizeSupplierProfileLookupKey(key);
    const params: unknown[] = [normalized.chainId, normalized.sid];
    const conditions = ["chain_id = $1", "sid = $2"];
    if (normalized.registeredBy !== undefined) {
      params.push(normalized.registeredBy);
      conditions.push(`registered_by = $${params.length}`);
    }
    const result = await this.#query<SupplierProfileRow>(
      "getLatestSupplierProfile",
      `SELECT ${SUPPLIER_PROFILE_COLUMNS} FROM zhixu_registry_supplier_profiles
       WHERE ${conditions.join(" AND ")}
       ORDER BY version DESC, registered_by ASC
       LIMIT 1`,
      params
    );
    const row = result.rows[0];
    return row ? supplierProfileFromRow(row) : undefined;
  }

  async listLatestSupplierProfiles(
    query: ListLatestSupplierProfilesQuery
  ): Promise<readonly SupplierProfileRecord[]> {
    const normalized = normalizeListLatestSupplierProfilesQuery(query);
    const params: unknown[] = [normalized.chainId];
    const innerConditions = ["chain_id = $1"];
    if (normalized.sids !== undefined) {
      params.push(normalized.sids);
      innerConditions.push(`sid = ANY($${params.length}::text[])`);
    }
    if (normalized.registeredBy !== undefined) {
      params.push(normalized.registeredBy);
      innerConditions.push(`registered_by = $${params.length}`);
    }
    if (normalized.registeredByBySid !== undefined) {
      const targetSids: string[] = [];
      const targetAddresses: string[] = [];
      for (const [sid, address] of normalized.registeredByBySid.entries()) {
        targetSids.push(sid);
        targetAddresses.push(address);
      }
      params.push(targetSids);
      const sidsParam = params.length;
      params.push(targetAddresses);
      const addressesParam = params.length;
      innerConditions.push(
        `(sid, registered_by) IN (SELECT * FROM unnest($${sidsParam}::text[], $${addressesParam}::text[]))`
      );
    }

    const outerConditions: string[] = [];
    if (normalized.region !== undefined) {
      params.push(normalized.region);
      outerConditions.push(`latest.regions @> ARRAY[$${params.length}]::text[]`);
    }
    if (normalized.category !== undefined) {
      params.push(normalized.category);
      outerConditions.push(`latest.categories @> ARRAY[$${params.length}]::text[]`);
    }
    if (normalized.capability !== undefined) {
      params.push(normalized.capability);
      outerConditions.push(`latest.capabilities @> ARRAY[$${params.length}]::text[]`);
    }
    if (normalized.visibility !== undefined) {
      params.push(normalized.visibility);
      outerConditions.push(`latest.visibility = $${params.length}`);
    }

    params.push(normalized.limit);
    const limitParam = params.length;

    const outerWhere =
      outerConditions.length > 0 ? `WHERE ${outerConditions.join(" AND ")}` : "";
    const result = await this.#query<SupplierProfileRow>(
      "listLatestSupplierProfiles",
      `SELECT ${SUPPLIER_PROFILE_COLUMNS} FROM (
         SELECT DISTINCT ON (sid) ${SUPPLIER_PROFILE_COLUMNS}
         FROM zhixu_registry_supplier_profiles
         WHERE ${innerConditions.join(" AND ")}
         ORDER BY sid ASC, version DESC, registered_by ASC
       ) AS latest
       ${outerWhere}
       ORDER BY latest.sid ASC
       LIMIT $${limitParam}`,
      params
    );
    return result.rows.map(supplierProfileFromRow);
  }

  async listStoreSupplierSids(
    query: ListStoreSupplierSidsQuery
  ): Promise<readonly Hex[]> {
    const normalized = normalizeListStoreSupplierSidsQuery(query);
    const { sql, params } = buildStoreSupplierSidsQuery(normalized, normalized.limit);
    const result = await this.#query<{ readonly sid: string }>(
      "listStoreSupplierSids",
      sql,
      params
    );
    return result.rows.map((row) => row.sid as Hex);
  }

  async listStoreSupplierSidsPage(
    query: ListStoreSupplierSidsQuery
  ): Promise<StoreSupplierSidsPage> {
    const normalized = normalizeListStoreSupplierSidsQuery(query);
    const { sql, params } = buildStoreSupplierSidsQuery(normalized, normalized.limit + 1);
    const result = await this.#query<{ readonly sid: string }>(
      "listStoreSupplierSidsPage",
      sql,
      params
    );
    const hasMore = result.rows.length > normalized.limit;
    const sids = result.rows.slice(0, normalized.limit).map((row) => row.sid as Hex);
    const nextCursor = hasMore ? sids[sids.length - 1] : undefined;
    return {
      sids,
      hasMore,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }

  async registerSupplierKybAttestation(
    input: SignedSupplierKybAttestationRecordInput
  ): Promise<SupplierKybAttestationRecord> {
    const fields = normalizeSupplierKybAttestationRecordFields(input);
    const signature = requireSignature(input.signature);
    await assertSupplierKybAttestationRecordSignature(fields, signature, {
      eip1271Verifier: this.#eip1271Verifier
    });

    const result = await this.#query<SupplierKybAttestationRow>(
      "registerSupplierKybAttestation",
      `INSERT INTO zhixu_registry_supplier_kyb_attestations (${SUPPLIER_KYB_ATTESTATION_COLUMNS})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (chain_id, sid, registrar_account, version) DO NOTHING
       RETURNING ${SUPPLIER_KYB_ATTESTATION_COLUMNS}`,
      [
        fields.chainId,
        fields.sid,
        fields.version,
        fields.registrarSid,
        fields.registrarName,
        fields.level,
        fields.status,
        fields.attestedAt,
        fields.expiresAt ?? null,
        fields.proofHash,
        fields.proofUri ?? null,
        fields.registrarAccount,
        signature,
        this.#now().toISOString()
      ]
    );
    const row = result.rows[0];
    if (!row) {
      throw new RegistryEntryConflictError(
        "supplier kyb attestation record already exists for this chainId/sid/registrarAccount/version",
        {
          chainId: fields.chainId,
          sid: fields.sid,
          registrarAccount: fields.registrarAccount,
          version: fields.version
        }
      );
    }
    return supplierKybAttestationFromRow(row);
  }

  async listSupplierKybAttestations(
    query: ListSupplierKybAttestationsQuery
  ): Promise<readonly SupplierKybAttestationRecord[]> {
    const normalized = normalizeListSupplierKybAttestationsQuery(query);
    const params: unknown[] = [normalized.chainId];
    const conditions = ["chain_id = $1"];
    if (normalized.sid !== undefined) {
      params.push(normalized.sid);
      conditions.push(`sid = $${params.length}`);
    }
    if (normalized.sids !== undefined) {
      params.push(normalized.sids);
      conditions.push(`sid = ANY($${params.length}::text[])`);
    }
    if (normalized.registrarAccounts !== undefined) {
      params.push(normalized.registrarAccounts);
      conditions.push(`registrar_account = ANY($${params.length}::text[])`);
    }
    params.push(normalized.limit);
    const limitParam = params.length;
    const sql = normalized.latestPerPair
      ? `SELECT DISTINCT ON (sid, registrar_account) ${SUPPLIER_KYB_ATTESTATION_COLUMNS}
         FROM zhixu_registry_supplier_kyb_attestations
         WHERE ${conditions.join(" AND ")}
         ORDER BY sid ASC, registrar_account ASC, version DESC
         LIMIT $${limitParam}`
      : `SELECT ${SUPPLIER_KYB_ATTESTATION_COLUMNS} FROM zhixu_registry_supplier_kyb_attestations
         WHERE ${conditions.join(" AND ")}
         ORDER BY sid ASC, registrar_account ASC, version ASC
         LIMIT $${limitParam}`;
    const result = await this.#query<SupplierKybAttestationRow>(
      "listSupplierKybAttestations",
      sql,
      params
    );
    return result.rows.map(supplierKybAttestationFromRow);
  }

  async registerVisibilityPolicy(
    input: SignedVisibilityPolicyRecordInput,
    options?: RegisterVisibilityPolicyOptions
  ): Promise<VisibilityPolicyRecord> {
    const validated = validateVisibilityPolicyRecordInput(input);
    const normalizedOptions = normalizeRegisterVisibilityPolicyOptions(options);
    const hasVersionGuardrails =
      normalizedOptions.requireMonotonicVersion ||
      normalizedOptions.maxVersionsPerKey !== undefined;

    if (hasVersionGuardrails) {
      const precheckStats = await this.#query<VisibilityPolicyStatsRow>(
        "registerVisibilityPolicy",
        VISIBILITY_POLICY_STATS_SQL,
        [validated.chainId, validated.planId, validated.planHash, validated.registeredBy]
      );
      assertVisibilityPolicyVersionGuardrails(validated, normalizedOptions, precheckStats.rows[0]);
    }

    await assertVisibilityPolicyRecordSignature(validated, validated.signature, {
      eip1271Verifier: this.#eip1271Verifier
    });

    const insertSql = `INSERT INTO zhixu_registry_visibility_policies (${VISIBILITY_POLICY_COLUMNS})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (chain_id, plan_id, plan_hash, registered_by, version) DO NOTHING
       RETURNING ${VISIBILITY_POLICY_COLUMNS}`;
    const insertParams = [
      validated.chainId,
      validated.planId,
      validated.planHash,
      validated.version,
      validated.rulesJson,
      validated.registeredBy,
      validated.signature,
      this.#now().toISOString()
    ];

    return this.#withTransaction("registerVisibilityPolicy", async (client) => {
      const lockKey = `visibility_policy:${validated.chainId}:${validated.planId}:${validated.planHash}:${validated.registeredBy}`;
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);
      if (hasVersionGuardrails) {
        const stats = await client.query<VisibilityPolicyStatsRow>(VISIBILITY_POLICY_STATS_SQL, [
          validated.chainId,
          validated.planId,
          validated.planHash,
          validated.registeredBy
        ]);
        assertVisibilityPolicyVersionGuardrails(validated, normalizedOptions, stats.rows[0]);
      }

      const result = await client.query<VisibilityPolicyRow>(insertSql, insertParams);
      const row = result.rows[0];
      if (!row) {
        throw new RegistryEntryConflictError(
          "visibility policy record already exists for this chainId/planId/planHash/registeredBy/version",
          {
            chainId: validated.chainId,
            planId: validated.planId,
            planHash: validated.planHash,
            registeredBy: validated.registeredBy,
            version: validated.version
          }
        );
      }
      return visibilityPolicyFromRow(row);
    });
  }

  async getLatestVisibilityPolicy(
    key: VisibilityPolicyLookupKey
  ): Promise<VisibilityPolicyRecord | undefined> {
    const normalized = normalizeVisibilityPolicyLookupKey(key);
    const result = await this.#query<VisibilityPolicyRow>(
      "getLatestVisibilityPolicy",
      `SELECT ${VISIBILITY_POLICY_COLUMNS} FROM zhixu_registry_visibility_policies
       WHERE chain_id = $1 AND plan_id = $2 AND plan_hash = $3 AND registered_by = $4
       ORDER BY version DESC
       LIMIT 1`,
      [normalized.chainId, normalized.planId, normalized.planHash, normalized.registeredBy]
    );
    const row = result.rows[0];
    return row ? visibilityPolicyFromRow(row) : undefined;
  }

  async recordDisclosureReceipt(
    input: DisclosureReceiptRecordInput,
    options?: RecordDisclosureReceiptOptions
  ): Promise<DisclosureReceiptRecord> {
    const fields = normalizeDisclosureReceiptRecordInput(input);
    if (!matchesVerifiedDisclosureRequest(options?.verifiedRequest, fields, this.#eip1271Verifier)) {
      await verifyDisclosureRequestSignature(
        {
          chainId: fields.chainId,
          viewer: fields.viewerAccount,
          targetSid: fields.targetSid,
          planId: fields.planId,
          orderId: fields.orderId,
          scope: fields.scope,
          purpose: fields.purpose,
          nonce: fields.nonce,
          issuedAt: fields.issuedAt,
          expiresAt: fields.expiresAt
        },
        fields.viewerSignature,
        { eip1271Verifier: this.#eip1271Verifier }
      );
    }

    let result: QueryResult<DisclosureReceiptRow>;
    try {
      result = await this.#query<DisclosureReceiptRow>(
        "recordDisclosureReceipt",
        `INSERT INTO zhixu_registry_disclosure_receipts (${DISCLOSURE_RECEIPT_COLUMNS})
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, NULL, NULL, NULL, NULL, $20)
         ON CONFLICT (chain_id, viewer_account, nonce) DO NOTHING
         RETURNING ${DISCLOSURE_RECEIPT_COLUMNS}`,
        [
          fields.receiptId,
          fields.chainId,
          fields.viewerAccount,
          fields.viewerSid,
          fields.targetSid,
          fields.disclosedSids,
          fields.planId,
          fields.orderId,
          fields.scope,
          fields.purpose,
          fields.disclosedHash,
          fields.salt,
          fields.nonce,
          fields.issuedAt,
          fields.expiresAt,
          fields.viewerSignature,
          fields.policyVersion ?? null,
          fields.asOfBlock ?? null,
          fields.commitmentTxHash ?? null,
          this.#now().toISOString()
        ]
      );
    } catch (error) {
      if (error instanceof RegistryStorageError && error.pgCode === "23505") {
        throw new RegistryEntryConflictError(
          "disclosure receipt already exists for this chainId/receiptId",
          {
            chainId: fields.chainId,
            receiptId: fields.receiptId
          }
        );
      }
      throw error;
    }
    const row = result.rows[0];
    if (!row) {
      throw new RegistryEntryConflictError(
        "disclosure receipt already exists for this chainId/viewerAccount/nonce",
        {
          chainId: fields.chainId,
          viewerAccount: fields.viewerAccount,
          nonce: fields.nonce
        }
      );
    }
    return disclosureReceiptFromRow(row);
  }

  async listDisclosureReceiptsByTarget(
    query: ListDisclosureReceiptsQuery
  ): Promise<readonly DisclosureReceiptRecord[]> {
    const normalized = normalizeListDisclosureReceiptsQuery(query);
    const result = await this.#query<DisclosureReceiptRow>(
      "listDisclosureReceiptsByTarget",
      `SELECT ${DISCLOSURE_RECEIPT_COLUMNS} FROM zhixu_registry_disclosure_receipts
       WHERE chain_id = $1 AND (target_sid = $2 OR disclosed_sids @> ARRAY[$2]::text[])
       ORDER BY created_at DESC, receipt_id ASC
       LIMIT $3`,
      [normalized.chainId, normalized.targetSid, normalized.limit]
    );
    return result.rows.map(disclosureReceiptFromRow);
  }

  async listUnanchoredDisclosureReceipts(
    query: ListUnanchoredDisclosureReceiptsQuery
  ): Promise<readonly DisclosureReceiptRecord[]> {
    const normalized = normalizeListUnanchoredDisclosureReceiptsQuery(query);
    const result = await this.#query<DisclosureReceiptRow>(
      "listUnanchoredDisclosureReceipts",
      `SELECT ${DISCLOSURE_RECEIPT_COLUMNS} FROM zhixu_registry_disclosure_receipts
       WHERE chain_id = $1 AND anchor_root IS NULL
       ORDER BY created_at ASC, receipt_id ASC
       LIMIT $2`,
      [normalized.chainId, normalized.limit]
    );
    return result.rows.map(disclosureReceiptFromRow);
  }

  async listPendingAnchorBatch(
    query: { readonly chainId: number }
  ): Promise<PendingDisclosureAnchorBatch | undefined> {
    const normalized = normalizeListUnanchoredDisclosureReceiptsQuery({ chainId: query.chainId });
    const rootResult = await this.#query<{ readonly pending_anchor_root: string }>(
      "listPendingAnchorBatch",
      `SELECT pending_anchor_root
       FROM zhixu_registry_disclosure_receipts
       WHERE chain_id = $1 AND anchor_root IS NULL AND pending_anchor_root IS NOT NULL
       ORDER BY created_at ASC, receipt_id ASC
       LIMIT 1`,
      [normalized.chainId]
    );
    const pendingRoot = rootResult.rows[0]?.pending_anchor_root as Hex | undefined;
    if (!pendingRoot) {
      return undefined;
    }
    const rowsResult = await this.#query<
      DisclosureReceiptRow & { readonly pending_anchor_tx_hash: string | null }
    >(
      "listPendingAnchorBatch",
      `SELECT ${DISCLOSURE_RECEIPT_COLUMNS}, pending_anchor_tx_hash
       FROM zhixu_registry_disclosure_receipts
       WHERE chain_id = $1 AND anchor_root IS NULL AND pending_anchor_root = $2
       ORDER BY created_at ASC, receipt_id ASC`,
      [normalized.chainId, pendingRoot]
    );
    if (rowsResult.rows.length === 0) {
      return undefined;
    }
    const pendingTxHash = rowsResult.rows.find((row) => row.pending_anchor_tx_hash !== null)
      ?.pending_anchor_tx_hash as Hex | undefined;
    return {
      anchorRoot: pendingRoot,
      ...(pendingTxHash !== undefined ? { pendingTxHash } : {}),
      receipts: rowsResult.rows.map(disclosureReceiptFromRow),
    };
  }

  async markReceiptsPendingAnchor(
    input: MarkDisclosureReceiptsPendingAnchorInput
  ): Promise<number> {
    const normalized = normalizeMarkDisclosureReceiptsPendingAnchorInput(input);
    return this.#withTransaction("markReceiptsPendingAnchor", async (client) => {
      const result = await client.query(
        `UPDATE zhixu_registry_disclosure_receipts
         SET pending_anchor_root = $1
         WHERE chain_id = $2
           AND receipt_id = ANY($3::text[])
           AND anchor_root IS NULL
           AND pending_anchor_root IS NULL`,
        [normalized.anchorRoot, normalized.chainId, normalized.receiptIds]
      );
      const updated = result.rowCount ?? 0;
      if (updated !== normalized.receiptIds.length) {
        throw new RegistryEntryConflictError(
          `concurrent anchor batch conflict: expected to mark ${normalized.receiptIds.length} receipts pending, marked ${updated}`,
          {
            chainId: normalized.chainId,
            anchorRoot: normalized.anchorRoot,
            expectedCount: normalized.receiptIds.length,
            updatedCount: updated
          }
        );
      }
      return updated;
    });
  }

  async recordPendingAnchorTxHash(
    input: RecordPendingAnchorTxHashInput
  ): Promise<number> {
    const normalized = normalizeRecordPendingAnchorTxHashInput(input);
    const result = await this.#query(
      "recordPendingAnchorTxHash",
      `UPDATE zhixu_registry_disclosure_receipts
       SET pending_anchor_tx_hash = $1
       WHERE chain_id = $2
         AND pending_anchor_root = $3
         AND anchor_root IS NULL`,
      [normalized.txHash, normalized.chainId, normalized.anchorRoot]
    );
    return result.rowCount ?? 0;
  }

  async markReceiptsAnchored(input: MarkDisclosureReceiptsAnchoredInput): Promise<number> {
    const normalized = normalizeMarkDisclosureReceiptsAnchoredInput(input);
    const receiptIds = normalized.entries.map((entry) => entry.receiptId);
    const merkleProofJsons = normalized.entries.map((entry) => JSON.stringify(entry.merkleProof));
    const result = await this.#query(
      "markReceiptsAnchored",
      `UPDATE zhixu_registry_disclosure_receipts AS r
       SET anchor_root = $1,
           anchorer = $2,
           anchor_tx_hash = $3,
           merkle_proof_json = v.merkle_proof_json,
           pending_anchor_root = NULL,
           pending_anchor_tx_hash = NULL
       FROM unnest($4::text[], $5::text[]) AS v(receipt_id, merkle_proof_json)
       WHERE r.chain_id = $6 AND r.receipt_id = v.receipt_id AND r.anchor_root IS NULL`,
      [
        normalized.anchorRoot,
        normalized.anchorer,
        normalized.anchorTxHash ?? null,
        receiptIds,
        merkleProofJsons,
        normalized.chainId
      ]
    );
    return result.rowCount ?? 0;
  }
}

function buildStoreSupplierSidsQuery(
  normalized: ReturnType<typeof normalizeListStoreSupplierSidsQuery>,
  rowLimit: number
): { readonly sql: string; readonly params: unknown[] } {
  const params: unknown[] = [normalized.chainId];
  let afterClause = "";
  if (normalized.afterSid !== undefined) {
    params.push(normalized.afterSid);
    afterClause = ` AND sid > $${params.length}`;
  }
  const hasProfileFilter =
    normalized.region !== undefined ||
    normalized.category !== undefined ||
    normalized.capability !== undefined ||
    normalized.visibility !== undefined;
  if (hasProfileFilter) {
    const outerConditions: string[] = [];
    if (normalized.visibility !== undefined) {
      params.push(normalized.visibility);
      outerConditions.push(`latest.visibility = $${params.length}`);
    }
    if (normalized.region !== undefined) {
      params.push(normalized.region);
      outerConditions.push(`latest.regions @> ARRAY[$${params.length}]::text[]`);
    }
    if (normalized.category !== undefined) {
      params.push(normalized.category);
      outerConditions.push(`latest.categories @> ARRAY[$${params.length}]::text[]`);
    }
    if (normalized.capability !== undefined) {
      params.push(normalized.capability);
      outerConditions.push(`latest.capabilities @> ARRAY[$${params.length}]::text[]`);
    }
    params.push(rowLimit);
    const limitParam = params.length;
    return {
      sql: `SELECT DISTINCT latest.sid
       FROM (
         SELECT DISTINCT ON (sid, registered_by) sid, regions, categories, capabilities, visibility
         FROM zhixu_registry_supplier_profiles
         WHERE chain_id = $1${afterClause}
         ORDER BY sid ASC, registered_by ASC, version DESC
       ) AS latest
       WHERE ${outerConditions.join(" AND ")}
       ORDER BY latest.sid ASC
       LIMIT $${limitParam}`,
      params,
    };
  }
  params.push(rowLimit);
  const limitParam = params.length;
  return {
    sql: `SELECT sid
     FROM (
       SELECT sid FROM zhixu_registry_supplier_profiles WHERE chain_id = $1${afterClause}
       UNION
       SELECT sid FROM zhixu_registry_supplier_kyb_attestations WHERE chain_id = $1${afterClause}
     ) AS sids
     ORDER BY sid ASC
     LIMIT $${limitParam}`,
    params,
  };
}

function assertVisibilityPolicyVersionGuardrails(
  fields: {
    readonly chainId: number;
    readonly planId: Hex;
    readonly planHash: Hex;
    readonly registeredBy: string;
    readonly version: number;
  },
  options: {
    readonly requireMonotonicVersion: boolean;
    readonly maxVersionsPerKey?: number;
  },
  statsRow: VisibilityPolicyStatsRow | undefined
): void {
  const currentMaxVersion =
    statsRow?.max_version !== null && statsRow?.max_version !== undefined
      ? Number(statsRow.max_version)
      : 0;
  const versionCount = Number(statsRow?.version_count ?? 0);

  if (options.requireMonotonicVersion && fields.version <= currentMaxVersion) {
    throw new RegistryEntryConflictError(
      `visibility policy version ${fields.version} must be greater than current latest version ${currentMaxVersion}`,
      {
        chainId: fields.chainId,
        planId: fields.planId,
        planHash: fields.planHash,
        registeredBy: fields.registeredBy,
        version: fields.version,
        currentMaxVersion
      }
    );
  }
  if (options.maxVersionsPerKey !== undefined && versionCount >= options.maxVersionsPerKey) {
    throw new RegistryEntryConflictError(
      `visibility policy version limit (${options.maxVersionsPerKey}) reached for this chainId/planId/planHash/registeredBy`,
      {
        chainId: fields.chainId,
        planId: fields.planId,
        planHash: fields.planHash,
        registeredBy: fields.registeredBy,
        version: fields.version,
        versionCount,
        maxVersionsPerKey: options.maxVersionsPerKey
      }
    );
  }
}

function wrapPostgresError(operation: string, error: unknown): RegistryStorageError {
  const pgCode = extractPgCode(error);
  const detail = error instanceof Error ? error.message : String(error);
  const suffix = pgCode ? ` (pg:${pgCode})` : "";
  return new RegistryStorageError(
    operation,
    `registry storage ${operation} failed${suffix}: ${detail}`,
    { cause: error, ...(pgCode !== undefined ? { pgCode } : {}) }
  );
}

function extractPgCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return undefined;
}

function zhixuRecordFromRow(row: ZhixuRecordRow): ZhixuRecord {
  return {
    chainId: Number(row.chain_id),
    planId: row.plan_id as Hex,
    planHash: row.plan_hash as Hex,
    version: Number(row.version),
    displayName: row.display_name,
    regions: row.regions,
    categories: row.categories,
    capabilities: row.capabilities,
    ...(row.descriptor_uri !== null ? { descriptorUri: row.descriptor_uri } : {}),
    descriptorHash: row.descriptor_hash as Hex,
    registeredBy: row.registered_by as Address,
    signature: row.signature as Hex,
    createdAt: row.created_at.toISOString()
  };
}

function zhixuAttestationFromRow(row: ZhixuAttestationRow): ZhixuAttestationRecord {
  return {
    chainId: Number(row.chain_id),
    planId: row.plan_id as Hex,
    planHash: row.plan_hash as Hex,
    descriptorHash: row.descriptor_hash as Hex,
    version: Number(row.version),
    attesterSid: row.attester_sid as Hex,
    attesterName: row.attester_name,
    level: row.level,
    status: row.status,
    attestedAt: row.attested_at,
    ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
    proofHash: row.proof_hash as Hex,
    ...(row.proof_uri !== null ? { proofUri: row.proof_uri } : {}),
    attesterAccount: row.attester_account as Address,
    signature: row.signature as Hex,
    createdAt: row.created_at.toISOString()
  };
}

function supplierProfileFromRow(row: SupplierProfileRow): SupplierProfileRecord {
  return {
    chainId: Number(row.chain_id),
    sid: row.sid as Hex,
    version: Number(row.version),
    entityType: row.entity_type,
    displayName: row.display_name,
    regions: row.regions,
    categories: row.categories,
    capabilities: row.capabilities,
    ownerSid: row.owner_sid as Hex,
    ...(row.code_audit_uri !== null ? { codeAuditUri: row.code_audit_uri } : {}),
    ...(row.metadata_uri !== null ? { metadataUri: row.metadata_uri } : {}),
    visibility: row.visibility,
    registeredBy: row.registered_by as Address,
    signature: row.signature as Hex,
    createdAt: row.created_at.toISOString()
  };
}

function supplierKybAttestationFromRow(row: SupplierKybAttestationRow): SupplierKybAttestationRecord {
  return {
    chainId: Number(row.chain_id),
    sid: row.sid as Hex,
    version: Number(row.version),
    registrarSid: row.registrar_sid as Hex,
    registrarName: row.registrar_name,
    level: row.level,
    status: row.status,
    attestedAt: row.attested_at,
    ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
    proofHash: row.proof_hash as Hex,
    ...(row.proof_uri !== null ? { proofUri: row.proof_uri } : {}),
    registrarAccount: row.registrar_account as Address,
    signature: row.signature as Hex,
    createdAt: row.created_at.toISOString()
  };
}

function visibilityPolicyFromRow(row: VisibilityPolicyRow): VisibilityPolicyRecord {
  return {
    chainId: Number(row.chain_id),
    planId: row.plan_id as Hex,
    planHash: row.plan_hash as Hex,
    version: Number(row.version),
    rules: JSON.parse(row.rules_json) as readonly VisibilityPolicyRule[],
    rulesJson: row.rules_json,
    registeredBy: row.registered_by as Address,
    signature: row.signature as Hex,
    createdAt: row.created_at.toISOString()
  };
}

function disclosureReceiptFromRow(row: DisclosureReceiptRow): DisclosureReceiptRecord {
  return {
    receiptId: row.receipt_id as Hex,
    chainId: Number(row.chain_id),
    viewerAccount: row.viewer_account as Address,
    viewerSid: row.viewer_sid as Hex,
    targetSid: row.target_sid as Hex,
    disclosedSids: row.disclosed_sids as readonly Hex[],
    planId: row.plan_id as Hex,
    orderId: row.order_id as Hex,
    scope: row.scope,
    purpose: row.purpose,
    disclosedHash: row.disclosed_hash as Hex,
    salt: row.salt as Hex,
    nonce: row.nonce as Hex,
    issuedAt: Number(row.issued_at),
    expiresAt: Number(row.expires_at),
    viewerSignature: row.viewer_signature as Hex,
    ...(row.policy_version !== null ? { policyVersion: Number(row.policy_version) } : {}),
    ...(row.as_of_block !== null ? { asOfBlock: row.as_of_block } : {}),
    ...(row.commitment_tx_hash !== null ? { commitmentTxHash: row.commitment_tx_hash as Hex } : {}),
    ...(row.anchor_root !== null ? { anchorRoot: row.anchor_root as Hex } : {}),
    ...(row.anchorer !== null ? { anchorer: row.anchorer as Address } : {}),
    ...(row.anchor_tx_hash !== null ? { anchorTxHash: row.anchor_tx_hash as Hex } : {}),
    ...(row.merkle_proof_json !== null
      ? { merkleProof: JSON.parse(row.merkle_proof_json) as readonly Hex[] }
      : {}),
    createdAt: row.created_at.toISOString()
  };
}
