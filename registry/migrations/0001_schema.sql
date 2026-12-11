-- Baseline schema for @zhixu-store/registry: append-only signed Zhixu records,
-- Zhixu KYZ attestations, supplier profiles, supplier KYB attestations,
-- plan visibility policies, and disclosure audit receipts (EOA + EIP-1271).

CREATE TABLE IF NOT EXISTS zhixu_registry_zhixu_records (
  chain_id BIGINT NOT NULL,
  plan_id TEXT NOT NULL CHECK (octet_length(plan_id) = 66),
  plan_hash TEXT NOT NULL CHECK (octet_length(plan_hash) = 66),
  version BIGINT NOT NULL CHECK (version >= 1),
  display_name TEXT NOT NULL CHECK (octet_length(display_name) > 0 AND octet_length(display_name) <= 2048),
  regions TEXT[] NOT NULL DEFAULT '{}',
  categories TEXT[] NOT NULL DEFAULT '{}',
  capabilities TEXT[] NOT NULL DEFAULT '{}',
  descriptor_uri TEXT CHECK (descriptor_uri IS NULL OR octet_length(descriptor_uri) <= 2048),
  descriptor_hash TEXT NOT NULL CHECK (octet_length(descriptor_hash) = 66),
  registered_by TEXT NOT NULL CHECK (octet_length(registered_by) = 42),
  signature TEXT NOT NULL CHECK (octet_length(signature) >= 4 AND octet_length(signature) <= 8194 AND octet_length(signature) % 2 = 0),
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (chain_id, plan_id, plan_hash, registered_by, version)
);

CREATE INDEX IF NOT EXISTS zhixu_registry_zhixu_records_latest_idx
  ON zhixu_registry_zhixu_records (chain_id, plan_id, plan_hash, registered_by, version DESC);

CREATE INDEX IF NOT EXISTS zhixu_registry_zhixu_records_regions_idx
  ON zhixu_registry_zhixu_records USING GIN (regions);

CREATE INDEX IF NOT EXISTS zhixu_registry_zhixu_records_categories_idx
  ON zhixu_registry_zhixu_records USING GIN (categories);

CREATE INDEX IF NOT EXISTS zhixu_registry_zhixu_records_capabilities_idx
  ON zhixu_registry_zhixu_records USING GIN (capabilities);

CREATE TABLE IF NOT EXISTS zhixu_registry_zhixu_attestations (
  chain_id BIGINT NOT NULL,
  plan_id TEXT NOT NULL CHECK (octet_length(plan_id) = 66),
  plan_hash TEXT NOT NULL CHECK (octet_length(plan_hash) = 66),
  descriptor_hash TEXT NOT NULL CHECK (octet_length(descriptor_hash) = 66),
  version BIGINT NOT NULL CHECK (version >= 1),
  attester_sid TEXT NOT NULL CHECK (octet_length(attester_sid) = 66),
  attester_name TEXT NOT NULL CHECK (octet_length(attester_name) > 0 AND octet_length(attester_name) <= 2048),
  level TEXT NOT NULL CHECK (octet_length(level) > 0 AND octet_length(level) <= 2048),
  status TEXT NOT NULL CHECK (status IN ('attested', 'revoked')),
  attested_at TEXT NOT NULL CHECK (octet_length(attested_at) > 0 AND octet_length(attested_at) <= 2048),
  attested_at_ts TIMESTAMPTZ NOT NULL,
  expires_at TEXT CHECK (expires_at IS NULL OR octet_length(expires_at) <= 2048),
  proof_hash TEXT NOT NULL CHECK (octet_length(proof_hash) = 66),
  proof_uri TEXT CHECK (proof_uri IS NULL OR octet_length(proof_uri) <= 2048),
  attester_account TEXT NOT NULL CHECK (octet_length(attester_account) = 42),
  signature TEXT NOT NULL CHECK (octet_length(signature) >= 4 AND octet_length(signature) <= 8194 AND octet_length(signature) % 2 = 0),
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (chain_id, plan_id, plan_hash, attester_account, version)
);

CREATE INDEX IF NOT EXISTS zhixu_registry_zhixu_attestations_latest_idx
  ON zhixu_registry_zhixu_attestations (chain_id, plan_id, plan_hash, attester_account, version DESC);

CREATE INDEX IF NOT EXISTS zhixu_registry_zhixu_attestations_attested_at_ts_idx
  ON zhixu_registry_zhixu_attestations (chain_id, plan_id, plan_hash, attested_at_ts);

CREATE TABLE IF NOT EXISTS zhixu_registry_supplier_profiles (
  chain_id BIGINT NOT NULL,
  sid TEXT NOT NULL CHECK (octet_length(sid) = 66),
  version BIGINT NOT NULL CHECK (version >= 1),
  entity_type TEXT NOT NULL CHECK (entity_type IN ('organization', 'individual', 'contract')),
  display_name TEXT NOT NULL CHECK (octet_length(display_name) > 0 AND octet_length(display_name) <= 2048),
  regions TEXT[] NOT NULL DEFAULT '{}',
  categories TEXT[] NOT NULL DEFAULT '{}',
  capabilities TEXT[] NOT NULL DEFAULT '{}',
  owner_sid TEXT NOT NULL CHECK (octet_length(owner_sid) = 66),
  code_audit_uri TEXT CHECK (code_audit_uri IS NULL OR octet_length(code_audit_uri) <= 2048),
  metadata_uri TEXT CHECK (metadata_uri IS NULL OR octet_length(metadata_uri) <= 2048),
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('public', 'private')),
  registered_by TEXT NOT NULL CHECK (octet_length(registered_by) = 42),
  signature TEXT NOT NULL CHECK (octet_length(signature) >= 4 AND octet_length(signature) <= 8194 AND octet_length(signature) % 2 = 0),
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (chain_id, sid, registered_by, version)
);

CREATE INDEX IF NOT EXISTS zhixu_registry_supplier_profiles_latest_idx
  ON zhixu_registry_supplier_profiles (chain_id, sid, version DESC, registered_by ASC);

CREATE INDEX IF NOT EXISTS zhixu_registry_supplier_profiles_regions_idx
  ON zhixu_registry_supplier_profiles USING GIN (regions);

CREATE INDEX IF NOT EXISTS zhixu_registry_supplier_profiles_categories_idx
  ON zhixu_registry_supplier_profiles USING GIN (categories);

CREATE INDEX IF NOT EXISTS zhixu_registry_supplier_profiles_capabilities_idx
  ON zhixu_registry_supplier_profiles USING GIN (capabilities);

CREATE TABLE IF NOT EXISTS zhixu_registry_supplier_kyb_attestations (
  chain_id BIGINT NOT NULL,
  sid TEXT NOT NULL CHECK (octet_length(sid) = 66),
  version BIGINT NOT NULL CHECK (version >= 1),
  registrar_sid TEXT NOT NULL CHECK (octet_length(registrar_sid) = 66),
  registrar_name TEXT NOT NULL CHECK (octet_length(registrar_name) > 0 AND octet_length(registrar_name) <= 2048),
  level TEXT NOT NULL CHECK (octet_length(level) > 0 AND octet_length(level) <= 2048),
  status TEXT NOT NULL CHECK (status IN ('attested', 'revoked')),
  attested_at TEXT NOT NULL CHECK (octet_length(attested_at) > 0 AND octet_length(attested_at) <= 2048),
  expires_at TEXT CHECK (expires_at IS NULL OR octet_length(expires_at) <= 2048),
  proof_hash TEXT NOT NULL CHECK (octet_length(proof_hash) = 66),
  proof_uri TEXT CHECK (proof_uri IS NULL OR octet_length(proof_uri) <= 2048),
  registrar_account TEXT NOT NULL CHECK (octet_length(registrar_account) = 42),
  signature TEXT NOT NULL CHECK (octet_length(signature) >= 4 AND octet_length(signature) <= 8194 AND octet_length(signature) % 2 = 0),
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (chain_id, sid, registrar_account, version)
);

CREATE INDEX IF NOT EXISTS zhixu_registry_supplier_kyb_attestations_latest_idx
  ON zhixu_registry_supplier_kyb_attestations (chain_id, sid, registrar_account, version DESC);

CREATE TABLE IF NOT EXISTS zhixu_registry_visibility_policies (
  chain_id BIGINT NOT NULL,
  plan_id TEXT NOT NULL CHECK (octet_length(plan_id) = 66),
  plan_hash TEXT NOT NULL CHECK (octet_length(plan_hash) = 66),
  version BIGINT NOT NULL CHECK (version >= 1),
  rules_json TEXT NOT NULL CHECK (octet_length(rules_json) <= 65536),
  registered_by TEXT NOT NULL CHECK (octet_length(registered_by) = 42),
  signature TEXT NOT NULL CHECK (octet_length(signature) >= 4 AND octet_length(signature) <= 8194 AND octet_length(signature) % 2 = 0),
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (chain_id, plan_id, plan_hash, registered_by, version)
);

CREATE TABLE IF NOT EXISTS zhixu_registry_disclosure_receipts (
  receipt_id TEXT NOT NULL CHECK (octet_length(receipt_id) = 66),
  chain_id BIGINT NOT NULL,
  viewer_account TEXT NOT NULL CHECK (octet_length(viewer_account) = 42),
  viewer_sid TEXT NOT NULL CHECK (octet_length(viewer_sid) = 66),
  target_sid TEXT NOT NULL CHECK (octet_length(target_sid) = 66),
  disclosed_sids TEXT[] NOT NULL DEFAULT '{}',
  plan_id TEXT NOT NULL CHECK (octet_length(plan_id) = 66),
  order_id TEXT NOT NULL CHECK (octet_length(order_id) = 66),
  scope TEXT NOT NULL CHECK (scope IN ('profile', 'disclosure_receipts')),
  purpose TEXT NOT NULL CHECK (octet_length(purpose) > 0 AND octet_length(purpose) <= 2048),
  disclosed_hash TEXT NOT NULL CHECK (octet_length(disclosed_hash) = 66),
  salt TEXT NOT NULL CHECK (octet_length(salt) = 66),
  nonce TEXT NOT NULL CHECK (octet_length(nonce) = 66),
  issued_at BIGINT NOT NULL CHECK (issued_at > 0),
  expires_at BIGINT NOT NULL CHECK (expires_at > issued_at),
  viewer_signature TEXT NOT NULL CHECK (octet_length(viewer_signature) >= 4 AND octet_length(viewer_signature) <= 8194 AND octet_length(viewer_signature) % 2 = 0),
  policy_version BIGINT CHECK (policy_version IS NULL OR policy_version >= 1),
  as_of_block BIGINT CHECK (as_of_block IS NULL OR as_of_block >= 0),
  commitment_tx_hash TEXT CHECK (commitment_tx_hash IS NULL OR octet_length(commitment_tx_hash) = 66),
  anchor_root TEXT CHECK (anchor_root IS NULL OR octet_length(anchor_root) = 66),
  anchorer TEXT CHECK (anchorer IS NULL OR (octet_length(anchorer) = 42 AND anchorer <> '0x0000000000000000000000000000000000000000')),
  anchor_tx_hash TEXT CHECK (anchor_tx_hash IS NULL OR octet_length(anchor_tx_hash) = 66),
  merkle_proof_json TEXT CHECK (merkle_proof_json IS NULL OR octet_length(merkle_proof_json) <= 65536),
  pending_anchor_root TEXT CHECK (pending_anchor_root IS NULL OR octet_length(pending_anchor_root) = 66),
  pending_anchor_tx_hash TEXT CHECK (pending_anchor_tx_hash IS NULL OR octet_length(pending_anchor_tx_hash) = 66),
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (chain_id, viewer_account, nonce),
  UNIQUE (chain_id, receipt_id),
  CHECK (
    (anchor_root IS NULL AND anchorer IS NULL AND anchor_tx_hash IS NULL AND merkle_proof_json IS NULL)
    OR (anchor_root IS NOT NULL AND anchorer IS NOT NULL AND merkle_proof_json IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS zhixu_registry_disclosure_receipts_target_idx
  ON zhixu_registry_disclosure_receipts (chain_id, target_sid, created_at DESC);

CREATE INDEX IF NOT EXISTS zhixu_registry_disclosure_receipts_disclosed_sids_idx
  ON zhixu_registry_disclosure_receipts USING GIN (disclosed_sids);

CREATE INDEX IF NOT EXISTS zhixu_registry_disclosure_receipts_unanchored_idx
  ON zhixu_registry_disclosure_receipts (chain_id, created_at ASC)
  WHERE anchor_root IS NULL;

CREATE INDEX IF NOT EXISTS zhixu_registry_disclosure_receipts_pending_anchor_idx
  ON zhixu_registry_disclosure_receipts (chain_id, pending_anchor_root, created_at ASC)
  WHERE anchor_root IS NULL AND pending_anchor_root IS NOT NULL;
