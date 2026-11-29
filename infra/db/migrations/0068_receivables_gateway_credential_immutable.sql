-- 0068_receivables_gateway_credential_immutable: a credential's owner is fixed and a credential is never deleted (OQ-148, PAY-08,
-- BR-ACC-01; I5 slice 4 review m1). Runs as ps_migrator. Touches only the receivables schema.
-- 0064 and 0065 check the credential of a payment or an event with an insert trigger (not a foreign key); that check holds only
-- while a credential's tenant, property and collecting entity never change and the row is never removed. A second guard (0048's
-- is left as it is) refuses, for every role, a change of the owner columns; DELETE and TRUNCATE are refused for every role
-- (ps_app never had DELETE). As 0064 does, the triggers are created only where the table exists, so the stream still applies when
-- replayed without 0046 (the I5 slice 1 forward-apply test); in the ordered stream the table always exists here.

CREATE FUNCTION receivables.gateway_credential_owner_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.property_id IS DISTINCT FROM OLD.property_id
    OR NEW.collecting_entity_id IS DISTINCT FROM OLD.collecting_entity_id
  THEN
    RAISE EXCEPTION 'receivables.gateway_credential: its tenant, property and collecting entity are fixed (OQ-148)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

DO $$
BEGIN
  IF to_regclass('receivables.gateway_credential') IS NOT NULL THEN
    EXECUTE 'CREATE TRIGGER gateway_credential_owner_guard BEFORE UPDATE ON receivables.gateway_credential
               FOR EACH ROW EXECUTE FUNCTION receivables.gateway_credential_owner_guard()';
    EXECUTE 'CREATE TRIGGER gateway_credential_no_delete BEFORE DELETE ON receivables.gateway_credential
               FOR EACH ROW EXECUTE FUNCTION receivables.forbid_mutation()';
    EXECUTE 'CREATE TRIGGER gateway_credential_no_truncate BEFORE TRUNCATE ON receivables.gateway_credential
               FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation()';
  END IF;
END
$$;
