// Postgres-backed registry: verifies wallet signatures, then appends immutable rows per key.

import type { Pool, QueryResult, QueryResultRow } from "pg";
import {
  normalizeDisclosureReceiptRecordInput,
  normalizeListDisclosureReceiptsQuery,
  normalizeListLatestSupplierProfilesQuery,
  normalizeListSupplierKybAttestationsQuery,
  normalizeListSupplierProfileHistoryQuery,
  normalizeListUnanchoredDisclosureReceiptsQuery,
  normalizeMarkDisclosureReceiptsAnchoredInput,
  normalizeSupplierKybAttestationRecordFields,
  normalizeSupplierProfileLookupKey,
  normalizeSupplierProfileRecordFields,
  normalizeVisibilityPolicyLookupKey,
  normalizeVisibilityPolicyRecordFields,
  normalizeZhixuRecordFields,
  normalizeZhixuRecordKey,
  requireSignature
} from "../canonical.js";
import { RegistryEntryConflictError, RegistryStorageError } from "../errors.js";
import type { ZhixuRegistryStore } from "../store.js";
import type {
  DisclosureReceiptRecord,
  DisclosureReceiptRecordInput,
  DisclosureScope,
  ListDisclosureReceiptsQuery,
  ListLatestSupplierKybAttestationsQuery,
  ListLatestSupplierProfilesQuery,
  ListSupplierKybAttestationsQuery,
  ListSupplierProfileHistoryQuery,
  ListUnanchoredDisclosureReceiptsQuery,
  MarkDisclosureReceiptsAnchoredInput,
  SignedSupplierKybAttestationRecordInput,
  SignedSupplierProfileRecordInput,
  SignedVisibilityPolicyRecordInput,
  SignedZhixuRecordInput,
  SupplierKybAttestationRecord,
  SupplierKybAttestationStatus,
  SupplierProfileEntityType,
  SupplierProfileLookupKey,
  SupplierProfileRecord,
  SupplierProfileVisibility,
  VisibilityPolicyLookupKey,
  VisibilityPolicyRecord,
  VisibilityPolicyRule,
  ZhixuRecord,
  ZhixuRecordKey
} from "../types.js";
import {
  assertDisclosureRequestSignature,
  assertSupplierKybAttestationRecordSignature,
  assertSupplierProfileRecordSignature,
  assertVisibilityPolicyRecordSignature,
  assertZhixuRecordSignature,
  type Eip1271SignatureVerifier
} from "../verify.js";

const ZHIXU_RECORD_COLUMNS = [
  "chain_id",
  "plan_id",
  "plan_hash",
  "descriptor_uri",
  "descriptor_hash",
  "schema_hash",
  "version",
  "registered_by",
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
  "anchor_tx_hash",
  "merkle_proof_json",
  "created_at"
].join(", ");

interface ZhixuRecordRow extends QueryResultRow {
  readonly chain_id: string;
  readonly plan_id: string;
  readonly plan_hash: string;
  readonly descriptor_uri: string | null;
  readonly descriptor_hash: string | null;
  readonly schema_hash: string | null;
  readonly version: string | null;
  readonly registered_by: string;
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
  readonly status: SupplierKybAttestationStatus;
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
  readonly anchor_tx_hash: string | null;
  readonly merkle_proof_json: string | null;
  readonly created_at: Date;
}

export interface PostgresZhixuRegistryStoreOptions {
  readonly pool: Pool;
  readonly now?: () => Date;
  readonly eip1271Verifier?: Eip1271SignatureVerifier | undefined;
}

export class PostgresZhixuRegistryStore implements ZhixuRegistryStore {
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

  async registerZhixuRecord(input: SignedZhixuRecordInput): Promise<ZhixuRecord> {
    const fields = normalizeZhixuRecordFields(input);
    const signature = requireSignature(input.signature);
    await assertZhixuRecordSignature(fields, signature, {
      eip1271Verifier: this.#eip1271Verifier
    });

    const result = await this.#query<ZhixuRecordRow>(
      "registerZhixuRecord",
      `INSERT INTO zhixu_registry_zhixu_records (chain_id, plan_id, plan_hash, descriptor_uri, descriptor_hash, schema_hash, version, registered_by, signature, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (chain_id, plan_id, plan_hash, registered_by) DO NOTHING
       RETURNING ${ZHIXU_RECORD_COLUMNS}`,
      [
        fields.chainId,
        fields.planId,
        fields.planHash,
        fields.descriptorUri ?? null,
        fields.descriptorHash ?? null,
        fields.schemaHash ?? null,
        fields.version ?? null,
        fields.registeredBy,
        signature,
        this.#now().toISOString()
      ]
    );
    const row = result.rows[0];
    if (!row) {
      throw new RegistryEntryConflictError("zhixu record already exists for this chainId/planId/planHash/registeredBy", {
        chainId: fields.chainId,
        planId: fields.planId,
        planHash: fields.planHash,
        registeredBy: fields.registeredBy
      });
    }
    return zhixuRecordFromRow(row);
  }

  async getZhixuRecord(key: ZhixuRecordKey): Promise<ZhixuRecord | undefined> {
    const normalized = normalizeZhixuRecordKey(key);
    const result = await this.#query<ZhixuRecordRow>(
      "getZhixuRecord",
      `SELECT ${ZHIXU_RECORD_COLUMNS} FROM zhixu_registry_zhixu_records
       WHERE chain_id = $1 AND plan_id = $2 AND plan_hash = $3 AND registered_by = $4`,
      [normalized.chainId, normalized.planId, normalized.planHash, normalized.registeredBy]
    );
    const row = result.rows[0];
    return row ? zhixuRecordFromRow(row) : undefined;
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
      outerConditions.push(`$${params.length} = ANY(latest.regions)`);
    }
    if (normalized.category !== undefined) {
      params.push(normalized.category);
      outerConditions.push(`$${params.length} = ANY(latest.categories)`);
    }
    if (normalized.capability !== undefined) {
      params.push(normalized.capability);
      outerConditions.push(`$${params.length} = ANY(latest.capabilities)`);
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

  async listSupplierProfileHistory(
    query: ListSupplierProfileHistoryQuery
  ): Promise<readonly SupplierProfileRecord[]> {
    const normalized = normalizeListSupplierProfileHistoryQuery(query);
    const params: unknown[] = [normalized.chainId, normalized.sid];
    const conditions = ["chain_id = $1", "sid = $2"];
    if (normalized.registeredBy !== undefined) {
      params.push(normalized.registeredBy);
      conditions.push(`registered_by = $${params.length}`);
    }
    params.push(normalized.limit);
    const limitParam = params.length;
    const result = await this.#query<SupplierProfileRow>(
      "listSupplierProfileHistory",
      `SELECT ${SUPPLIER_PROFILE_COLUMNS} FROM zhixu_registry_supplier_profiles
       WHERE ${conditions.join(" AND ")}
       ORDER BY version ASC, registered_by ASC
       LIMIT $${limitParam}`,
      params
    );
    return result.rows.map(supplierProfileFromRow);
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
    return this.#listSupplierKybAttestations("listSupplierKybAttestations", query);
  }

  async listLatestSupplierKybAttestations(
    query: ListLatestSupplierKybAttestationsQuery
  ): Promise<readonly SupplierKybAttestationRecord[]> {
    return this.#listSupplierKybAttestations("listLatestSupplierKybAttestations", {
      ...query,
      latestPerPair: true
    });
  }

  async #listSupplierKybAttestations(
    operation: string,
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
    if (normalized.registrarAccount !== undefined) {
      params.push(normalized.registrarAccount);
      conditions.push(`registrar_account = $${params.length}`);
    }
    if (normalized.registrarAccounts !== undefined) {
      params.push(normalized.registrarAccounts);
      conditions.push(`registrar_account = ANY($${params.length}::text[])`);
    }
    if (normalized.asOf !== undefined) {
      params.push(normalized.asOf);
      conditions.push(`attested_at::timestamptz <= $${params.length}::timestamptz`);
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
    const result = await this.#query<SupplierKybAttestationRow>(operation, sql, params);
    return result.rows.map(supplierKybAttestationFromRow);
  }

  async registerVisibilityPolicy(
    input: SignedVisibilityPolicyRecordInput
  ): Promise<VisibilityPolicyRecord> {
    const fields = normalizeVisibilityPolicyRecordFields(input);
    const signature = requireSignature(input.signature);
    await assertVisibilityPolicyRecordSignature(fields, signature, {
      eip1271Verifier: this.#eip1271Verifier
    });

    const result = await this.#query<VisibilityPolicyRow>(
      "registerVisibilityPolicy",
      `INSERT INTO zhixu_registry_visibility_policies (${VISIBILITY_POLICY_COLUMNS})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (chain_id, plan_id, plan_hash, registered_by, version) DO NOTHING
       RETURNING ${VISIBILITY_POLICY_COLUMNS}`,
      [
        fields.chainId,
        fields.planId,
        fields.planHash,
        fields.version,
        fields.rulesJson,
        fields.registeredBy,
        signature,
        this.#now().toISOString()
      ]
    );
    const row = result.rows[0];
    if (!row) {
      throw new RegistryEntryConflictError(
        "visibility policy record already exists for this chainId/planId/planHash/registeredBy/version",
        {
          chainId: fields.chainId,
          planId: fields.planId,
          planHash: fields.planHash,
          registeredBy: fields.registeredBy,
          version: fields.version
        }
      );
    }
    return visibilityPolicyFromRow(row);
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
    input: DisclosureReceiptRecordInput
  ): Promise<DisclosureReceiptRecord> {
    const fields = normalizeDisclosureReceiptRecordInput(input);
    await assertDisclosureRequestSignature(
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

    const result = await this.#query<DisclosureReceiptRow>(
      "recordDisclosureReceipt",
      `INSERT INTO zhixu_registry_disclosure_receipts (${DISCLOSURE_RECEIPT_COLUMNS})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, NULL, NULL, NULL, $20)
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

  async markReceiptsAnchored(input: MarkDisclosureReceiptsAnchoredInput): Promise<number> {
    const normalized = normalizeMarkDisclosureReceiptsAnchoredInput(input);
    const receiptIds = normalized.entries.map((entry) => entry.receiptId);
    const merkleProofJsons = normalized.entries.map((entry) => JSON.stringify(entry.merkleProof));
    const result = await this.#query(
      "markReceiptsAnchored",
      `UPDATE zhixu_registry_disclosure_receipts AS r
       SET anchor_root = $1, anchor_tx_hash = $2, merkle_proof_json = v.merkle_proof_json
       FROM unnest($3::text[], $4::text[]) AS v(receipt_id, merkle_proof_json)
       WHERE r.chain_id = $5 AND r.receipt_id = v.receipt_id AND r.anchor_root IS NULL`,
      [
        normalized.anchorRoot,
        normalized.anchorTxHash,
        receiptIds,
        merkleProofJsons,
        normalized.chainId
      ]
    );
    return result.rowCount ?? 0;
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
    planId: row.plan_id,
    planHash: row.plan_hash,
    ...(row.descriptor_uri !== null ? { descriptorUri: row.descriptor_uri } : {}),
    ...(row.descriptor_hash !== null ? { descriptorHash: row.descriptor_hash } : {}),
    ...(row.schema_hash !== null ? { schemaHash: row.schema_hash } : {}),
    ...(row.version !== null ? { version: row.version } : {}),
    registeredBy: row.registered_by,
    signature: row.signature,
    createdAt: row.created_at.toISOString()
  };
}

function supplierProfileFromRow(row: SupplierProfileRow): SupplierProfileRecord {
  return {
    chainId: Number(row.chain_id),
    sid: row.sid,
    version: Number(row.version),
    entityType: row.entity_type,
    displayName: row.display_name,
    regions: row.regions,
    categories: row.categories,
    capabilities: row.capabilities,
    ownerSid: row.owner_sid,
    ...(row.code_audit_uri !== null ? { codeAuditUri: row.code_audit_uri } : {}),
    ...(row.metadata_uri !== null ? { metadataUri: row.metadata_uri } : {}),
    visibility: row.visibility,
    registeredBy: row.registered_by,
    signature: row.signature,
    createdAt: row.created_at.toISOString()
  };
}

function supplierKybAttestationFromRow(row: SupplierKybAttestationRow): SupplierKybAttestationRecord {
  return {
    chainId: Number(row.chain_id),
    sid: row.sid,
    version: Number(row.version),
    registrarSid: row.registrar_sid,
    registrarName: row.registrar_name,
    level: row.level,
    status: row.status,
    attestedAt: row.attested_at,
    ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
    proofHash: row.proof_hash,
    ...(row.proof_uri !== null ? { proofUri: row.proof_uri } : {}),
    registrarAccount: row.registrar_account,
    signature: row.signature,
    createdAt: row.created_at.toISOString()
  };
}

function visibilityPolicyFromRow(row: VisibilityPolicyRow): VisibilityPolicyRecord {
  return {
    chainId: Number(row.chain_id),
    planId: row.plan_id,
    planHash: row.plan_hash,
    version: Number(row.version),
    rules: JSON.parse(row.rules_json) as readonly VisibilityPolicyRule[],
    rulesJson: row.rules_json,
    registeredBy: row.registered_by,
    signature: row.signature,
    createdAt: row.created_at.toISOString()
  };
}

function disclosureReceiptFromRow(row: DisclosureReceiptRow): DisclosureReceiptRecord {
  return {
    receiptId: row.receipt_id,
    chainId: Number(row.chain_id),
    viewerAccount: row.viewer_account,
    viewerSid: row.viewer_sid,
    targetSid: row.target_sid,
    disclosedSids: row.disclosed_sids,
    planId: row.plan_id,
    orderId: row.order_id,
    scope: row.scope,
    purpose: row.purpose,
    disclosedHash: row.disclosed_hash,
    salt: row.salt,
    nonce: row.nonce,
    issuedAt: Number(row.issued_at),
    expiresAt: Number(row.expires_at),
    viewerSignature: row.viewer_signature,
    ...(row.policy_version !== null ? { policyVersion: Number(row.policy_version) } : {}),
    ...(row.as_of_block !== null ? { asOfBlock: row.as_of_block } : {}),
    ...(row.commitment_tx_hash !== null ? { commitmentTxHash: row.commitment_tx_hash } : {}),
    ...(row.anchor_root !== null ? { anchorRoot: row.anchor_root } : {}),
    ...(row.anchor_tx_hash !== null ? { anchorTxHash: row.anchor_tx_hash } : {}),
    ...(row.merkle_proof_json !== null
      ? { merkleProof: JSON.parse(row.merkle_proof_json) as readonly string[] }
      : {}),
    createdAt: row.created_at.toISOString()
  };
}
