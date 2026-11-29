-- Append-only signed disclosure audit receipts with blinded Merkle anchoring fields.

CREATE TABLE IF NOT EXISTS zhixu_registry_disclosure_receipts (
  receipt_id TEXT NOT NULL CHECK (octet_length(receipt_id) = 66),
  chain_id BIGINT NOT NULL,
  viewer_account TEXT NOT NULL CHECK (octet_length(viewer_account) = 42),
  viewer_sid TEXT NOT NULL CHECK (octet_length(viewer_sid) = 66),
  target_sid TEXT NOT NULL CHECK (octet_length(target_sid) = 66),
  disclosed_sids TEXT[] NOT NULL DEFAULT '{}',
  plan_id TEXT NOT NULL CHECK (octet_length(plan_id) = 66),
  order_id TEXT NOT NULL CHECK (octet_length(order_id) = 66),
  scope TEXT NOT NULL CHECK (scope IN ('profile', 'proof_pack', 'disclosure_receipts')),
  purpose TEXT NOT NULL CHECK (octet_length(purpose) > 0 AND octet_length(purpose) <= 2048),
  disclosed_hash TEXT NOT NULL CHECK (octet_length(disclosed_hash) = 66),
  salt TEXT NOT NULL CHECK (octet_length(salt) = 66),
  nonce TEXT NOT NULL CHECK (octet_length(nonce) = 66),
  issued_at BIGINT NOT NULL CHECK (issued_at > 0),
  expires_at BIGINT NOT NULL CHECK (expires_at > issued_at),
  viewer_signature TEXT NOT NULL CHECK (octet_length(viewer_signature) = 132),
  policy_version BIGINT CHECK (policy_version IS NULL OR policy_version >= 1),
  as_of_block BIGINT CHECK (as_of_block IS NULL OR as_of_block >= 0),
  commitment_tx_hash TEXT CHECK (commitment_tx_hash IS NULL OR octet_length(commitment_tx_hash) = 66),
  anchor_root TEXT CHECK (anchor_root IS NULL OR octet_length(anchor_root) = 66),
  anchor_tx_hash TEXT CHECK (anchor_tx_hash IS NULL OR octet_length(anchor_tx_hash) = 66),
  merkle_proof_json TEXT CHECK (merkle_proof_json IS NULL OR octet_length(merkle_proof_json) <= 65536),
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (chain_id, viewer_account, nonce),
  UNIQUE (chain_id, receipt_id)
);

CREATE INDEX IF NOT EXISTS zhixu_registry_disclosure_receipts_target_idx
  ON zhixu_registry_disclosure_receipts (chain_id, target_sid, created_at DESC);

CREATE INDEX IF NOT EXISTS zhixu_registry_disclosure_receipts_disclosed_sids_idx
  ON zhixu_registry_disclosure_receipts USING GIN (disclosed_sids);

CREATE INDEX IF NOT EXISTS zhixu_registry_disclosure_receipts_unanchored_idx
  ON zhixu_registry_disclosure_receipts (chain_id, created_at ASC)
  WHERE anchor_root IS NULL;
