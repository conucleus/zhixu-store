-- Append-only supplier profiles, registrar KYB attestation summaries, and plan visibility policies.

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
  signature TEXT NOT NULL CHECK (octet_length(signature) = 132),
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (chain_id, sid, registered_by, version)
);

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
  signature TEXT NOT NULL CHECK (octet_length(signature) = 132),
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (chain_id, sid, registrar_account, version)
);

CREATE TABLE IF NOT EXISTS zhixu_registry_visibility_policies (
  chain_id BIGINT NOT NULL,
  plan_id TEXT NOT NULL CHECK (octet_length(plan_id) = 66),
  plan_hash TEXT NOT NULL CHECK (octet_length(plan_hash) = 66),
  version BIGINT NOT NULL CHECK (version >= 1),
  rules_json TEXT NOT NULL CHECK (octet_length(rules_json) <= 65536),
  registered_by TEXT NOT NULL CHECK (octet_length(registered_by) = 42),
  signature TEXT NOT NULL CHECK (octet_length(signature) = 132),
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (chain_id, plan_id, plan_hash, registered_by, version)
);
