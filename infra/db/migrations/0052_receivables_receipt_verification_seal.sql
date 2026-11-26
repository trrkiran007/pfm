-- 0052_receivables_receipt_verification_seal: the receipt verification token is kept as its HMAC and a sealed copy, each with the
-- version of its key (OQ-120, RCT-08, RCT-07, ADR-0008; I5 slice 2 fix pass, architect M1, contract-tester D2). Runs as
-- ps_migrator. Touches only the receivables schema. Forward only: 0051 is not edited.
-- The sealed copy is AES-256-GCM under a purpose key derived from RECEIVABLES_KEK for this use only (never the HMAC key),
-- bound to the receipt id. It is read only by the receipt renderer; no response, log or event carries it. The columns are named
-- `verification_*`: `token_hmac` stays the only column named for the token (ADR-0008: none holds it in clear).

ALTER TABLE receivables.receipt
  -- The version of the key that made token_hmac; verification uses it. Every receipt so far was made with version 1.
  ADD COLUMN verification_hmac_key_version smallint CHECK (verification_hmac_key_version IS NULL OR verification_hmac_key_version BETWEEN 1 AND 32767),
  -- The renderer's sealed copy of the token: iv (12) || tag (16) || ciphertext.
  ADD COLUMN verification_sealed bytea CHECK (verification_sealed IS NULL OR octet_length(verification_sealed) BETWEEN 29 AND 256),
  ADD COLUMN verification_seal_key_version smallint CHECK (verification_seal_key_version IS NULL OR verification_seal_key_version BETWEEN 1 AND 32767),
  ADD CONSTRAINT receipt_verification_seal_shape CHECK ((verification_sealed IS NULL) = (verification_seal_key_version IS NULL));

-- Receipts already numbered (development databases only) were made with the version 1 HMAC key; their raw token is gone, so
-- they keep no sealed copy (nullable for them alone). The 0051 guard does not cover the new columns, so this runs.
UPDATE receivables.receipt SET verification_hmac_key_version = 1 WHERE verification_hmac_key_version IS NULL;
ALTER TABLE receivables.receipt ALTER COLUMN verification_hmac_key_version SET NOT NULL;

-- OQ-120: a new receipt must carry the sealed copy and both key versions (refused for every role, check_violation).
CREATE FUNCTION receivables.receipt_token_required() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.verification_sealed IS NULL OR NEW.verification_seal_key_version IS NULL OR NEW.verification_hmac_key_version IS NULL THEN
    RAISE EXCEPTION 'receivables.receipt: a new receipt carries the sealed token copy and both key versions (OQ-120)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER receipt_token_required BEFORE INSERT ON receivables.receipt
  FOR EACH ROW EXECUTE FUNCTION receivables.receipt_token_required();

-- BR-MNY-03 / ADR-0011 Addendum A: the 0051 guard, replaced forward to freeze the token columns too.
CREATE OR REPLACE FUNCTION receivables.receipt_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.property_id IS DISTINCT FROM OLD.property_id
    OR NEW.payment_id IS DISTINCT FROM OLD.payment_id
    OR NEW.account_id IS DISTINCT FROM OLD.account_id
    OR NEW.collecting_entity_id IS DISTINCT FROM OLD.collecting_entity_id
    OR NEW.number_series_id IS DISTINCT FROM OLD.number_series_id
    OR NEW.sequence_no IS DISTINCT FROM OLD.sequence_no
    OR NEW.number IS DISTINCT FROM OLD.number
    OR NEW.financial_year IS DISTINCT FROM OLD.financial_year
    OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor
    OR NEW.issue_date IS DISTINCT FROM OLD.issue_date
    OR NEW.issued_at IS DISTINCT FROM OLD.issued_at
    OR NEW.token_hmac IS DISTINCT FROM OLD.token_hmac
    OR NEW.verification_hmac_key_version IS DISTINCT FROM OLD.verification_hmac_key_version
    OR NEW.verification_sealed IS DISTINCT FROM OLD.verification_sealed
    OR NEW.verification_seal_key_version IS DISTINCT FROM OLD.verification_seal_key_version
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'receivables.receipt: a receipt and its number are fixed (BR-MNY-03, RCT-06)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state = 'cancelled' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'receivables.receipt: cancelled is terminal (ADR-0011)' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state
    AND (OLD.state, NEW.state) NOT IN (('provisional', 'issued'), ('provisional', 'cancelled'), ('issued', 'cancelled')) THEN
    RAISE EXCEPTION 'receivables.receipt: % to % is not a receipt transition (ADR-0011)', OLD.state, NEW.state
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

-- Architect m10 / OQ-120: the runtime role updates only the columns the receipt machine changes (cancelling, slices 3 and 5);
-- never the number, the amount or the token columns.
REVOKE UPDATE ON receivables.receipt FROM ps_app;
GRANT UPDATE (state, cancelled_at, version, updated_at, updated_by) ON receivables.receipt TO ps_app;
