-- 0048_receivables_gateway_credential_guard: the runtime role may change a gateway credential only by marking it replaced
-- (PAY-08, BR-PAY-09, BR-MNY-03; I5 slice 1 review m4). Runs as ps_migrator. Touches only the receivables schema.
--
-- One live merchant account per collecting entity (PAY-08): the partial unique index gateway_credential_one_live of 0046
-- enforces it; the check gateway_credential_replaced_shape of 0046 only ties `replaced` to a named successor (review m8:
-- the note sat above that check in 0046, which is not edited).
--
-- A credential row is sealed once written: its secrets, its data key and the key id never change. A replacement writes a new
-- row and marks the old one `replaced` naming the new one; that update touches only status, replaced_by, updated_at,
-- updated_by and version, so those are the only columns ps_app may update. The guard trigger refuses, for every role, a
-- replaced credential going live again and any change of the key id or the sealed secrets. Re-wrapping the data key on a KEK
-- rotation (wrapped_dek, kek_version; ADR-0014) is not a runtime write and stays outside ps_app's column grants.

-- ---------- Column-level grants for the runtime role ----------
REVOKE UPDATE ON receivables.gateway_credential FROM ps_app;
GRANT UPDATE (status, replaced_by, updated_at, updated_by, version) ON receivables.gateway_credential TO ps_app;

-- ---------- Guard (every role) ----------
CREATE FUNCTION receivables.gateway_credential_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'replaced' AND NEW.status = 'live' THEN
    RAISE EXCEPTION 'receivables.gateway_credential: a replaced credential never becomes live again (PAY-08)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.key_id IS DISTINCT FROM OLD.key_id
    OR NEW.key_secret_sealed IS DISTINCT FROM OLD.key_secret_sealed
    OR NEW.webhook_secret_sealed IS DISTINCT FROM OLD.webhook_secret_sealed
  THEN
    RAISE EXCEPTION 'receivables.gateway_credential: the key id and the sealed secrets are fixed; a new credential is a new row (BR-PAY-09)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER gateway_credential_guard BEFORE UPDATE ON receivables.gateway_credential
  FOR EACH ROW EXECUTE FUNCTION receivables.gateway_credential_guard();
