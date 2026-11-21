-- 0008_audit_key_rotation (I1 review M9, ADR-0014). Touches only the `audit` schema.
-- A subject key may move: present -> shredded (erasure), or present -> present with a higher
-- kek_version (KEK rotation by re-wrapping). Never shredded -> present, never deleted.
CREATE OR REPLACE FUNCTION audit.guard_subject_key() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'pii subject keys are never deleted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.subject_id <> OLD.subject_id OR NEW.tenant_scope <> OLD.tenant_scope OR OLD.wrapped_dek IS NULL THEN
    RAISE EXCEPTION 'pii subject keys can only be shredded or re-wrapped' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.wrapped_dek IS NOT NULL AND NEW.kek_version <= OLD.kek_version THEN
    RAISE EXCEPTION 're-wrapping a pii subject key requires a higher kek_version' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
