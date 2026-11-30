ALTER TABLE zhixu_registry_zhixu_records
  DROP CONSTRAINT IF EXISTS zhixu_registry_zhixu_records_signature_check,
  ADD CONSTRAINT zhixu_registry_zhixu_records_signature_check
    CHECK (octet_length(signature) >= 4 AND octet_length(signature) <= 8194 AND octet_length(signature) % 2 = 0);

ALTER TABLE zhixu_registry_supplier_profiles
  DROP CONSTRAINT IF EXISTS zhixu_registry_supplier_profiles_signature_check,
  ADD CONSTRAINT zhixu_registry_supplier_profiles_signature_check
    CHECK (octet_length(signature) >= 4 AND octet_length(signature) <= 8194 AND octet_length(signature) % 2 = 0);

ALTER TABLE zhixu_registry_supplier_kyb_attestations
  DROP CONSTRAINT IF EXISTS zhixu_registry_supplier_kyb_attestations_signature_check,
  ADD CONSTRAINT zhixu_registry_supplier_kyb_attestations_signature_check
    CHECK (octet_length(signature) >= 4 AND octet_length(signature) <= 8194 AND octet_length(signature) % 2 = 0);

ALTER TABLE zhixu_registry_visibility_policies
  DROP CONSTRAINT IF EXISTS zhixu_registry_visibility_policies_signature_check,
  ADD CONSTRAINT zhixu_registry_visibility_policies_signature_check
    CHECK (octet_length(signature) >= 4 AND octet_length(signature) <= 8194 AND octet_length(signature) % 2 = 0);

ALTER TABLE zhixu_registry_disclosure_receipts
  DROP CONSTRAINT IF EXISTS zhixu_registry_disclosure_receipts_viewer_signature_check,
  ADD CONSTRAINT zhixu_registry_disclosure_receipts_viewer_signature_check
    CHECK (octet_length(viewer_signature) >= 4 AND octet_length(viewer_signature) <= 8194 AND octet_length(viewer_signature) % 2 = 0);
