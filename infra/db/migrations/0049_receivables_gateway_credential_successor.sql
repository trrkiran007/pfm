-- 0049_receivables_gateway_credential_successor: a replaced credential's successor is fixed once set, and a credential never
-- names itself (PAY-08, OQ-115; I5 slice 1 QA). Runs as ps_migrator. Touches only the receivables schema. Replaces the guard
-- function of 0048 (same trigger); its two earlier refusals are unchanged.
--
-- OQ-115 relies on the replacement chain: webhooks for an order are verified with the credential that created it, so a
-- successor link that could be re-pointed, or a credential marked replaced by itself (leaving the entity no live
-- credential), would corrupt that chain.

CREATE OR REPLACE FUNCTION receivables.gateway_credential_guard() RETURNS trigger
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
  IF OLD.replaced_by IS NOT NULL AND NEW.replaced_by IS DISTINCT FROM OLD.replaced_by THEN
    RAISE EXCEPTION 'receivables.gateway_credential: a replaced credential''s successor is fixed (OQ-115)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.replaced_by = NEW.id THEN
    RAISE EXCEPTION 'receivables.gateway_credential: a credential cannot replace itself (PAY-08)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
