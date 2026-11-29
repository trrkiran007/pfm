-- 0051_receivables_receipts: one receipt per payment with a gapless number, the receipt series kind and the payment ledger
-- entry types (RCT-01, RCT-02, RCT-06, RCT-08, BR-PAY-08, BR-MNY-03, BR-MNY-05, OQ-01, OQ-06, OQ-15; ADR-0007, ADR-0008, ADR-0011,
-- ADR-0015; I5 slice 2). Runs as ps_migrator. Touches only the receivables schema.
-- A receipt is numbered from the row-locked number_series row of kind `receipt` inside the posting transaction (BR-MNY-05). Its
-- number is display data only (ADR-0008); a cancelled receipt keeps it (RCT-06). The verification token is never stored: only
-- its keyed HMAC is (ADR-0008 point 5). The PDF columns arrive with the receipt documents (slice 6).

CREATE TABLE receivables.receipt (
  id                    uuid        PRIMARY KEY,
  tenant_id             uuid        NOT NULL,
  property_id           uuid        NOT NULL,
  payment_id            uuid        NOT NULL,
  account_id            uuid        NOT NULL,
  -- The collecting entity whose receipt series numbered it (OQ-01).
  collecting_entity_id  uuid        NOT NULL,
  number_series_id      uuid        NOT NULL,
  sequence_no           integer     NOT NULL CHECK (sequence_no BETWEEN 1 AND 999999),
  -- Display only (ADR-0008): PREFIX/YYYY/NNNNNN, at most 16 characters (OQ-82).
  number                text        NOT NULL CHECK (number ~ '^[A-Z0-9-]{1,4}/[0-9]{4}/[0-9]{6}$'),
  financial_year        smallint    NOT NULL CHECK (financial_year BETWEEN 2000 AND 2999),
  -- ADR-0011 Addendum A (OQ-06): provisional (a cheque before clearance), issued, cancelled.
  state                 text        NOT NULL CHECK (state IN ('provisional', 'issued', 'cancelled')),
  amount_minor          bigint      NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 9007199254740991),
  -- BR-MNY-06: the property-local day of issue.
  issue_date            date        NOT NULL,
  issued_at             timestamptz NOT NULL,
  -- ADR-0008: the keyed HMAC of a token of at least 128 bits from a CSPRNG; the raw token never reaches the database.
  token_hmac            bytea       NOT NULL CHECK (octet_length(token_hmac) BETWEEN 16 AND 64),
  cancelled_at          timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_by            uuid,
  deleted_at            timestamptz CHECK (deleted_at IS NULL),
  version               integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  CONSTRAINT receipt_cancel_fields CHECK ((state = 'cancelled') = (cancelled_at IS NOT NULL)),
  UNIQUE (tenant_id, property_id, id),
  -- BR-PAY-08: exactly one receipt per payment.
  CONSTRAINT receipt_one_per_payment UNIQUE (payment_id),
  -- BR-MNY-05: a sequence is used once per series; the series row lock makes it gapless.
  CONSTRAINT receipt_sequence_once UNIQUE (number_series_id, sequence_no),
  CONSTRAINT receipt_token_once UNIQUE (token_hmac),
  CONSTRAINT receipt_payment_same_account
    FOREIGN KEY (tenant_id, property_id, account_id, payment_id)
    REFERENCES receivables.payment (tenant_id, property_id, account_id, id),
  CONSTRAINT receipt_entity_same_property
    FOREIGN KEY (tenant_id, property_id, collecting_entity_id)
    REFERENCES receivables.collecting_entity (tenant_id, property_id, id),
  CONSTRAINT receipt_series_same_property
    FOREIGN KEY (tenant_id, property_id, number_series_id) REFERENCES receivables.number_series (tenant_id, property_id, id)
);
CREATE INDEX receipt_account_idx ON receivables.receipt (account_id, issued_at);

-- BR-MNY-03 / ADR-0011 Addendum A: a receipt's substance and number are fixed; provisional may become issued or cancelled, issued
-- may become cancelled; cancelled is terminal. Refused for every role (check_violation).
CREATE FUNCTION receivables.receipt_guard() RETURNS trigger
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

CREATE TRIGGER receipt_guard BEFORE UPDATE ON receivables.receipt
  FOR EACH ROW EXECUTE FUNCTION receivables.receipt_guard();
-- BR-MNY-03: a receipt is never deleted, by any role (a reversal cancels it and keeps its number).
CREATE TRIGGER receipt_no_delete BEFORE DELETE ON receivables.receipt
  FOR EACH ROW EXECUTE FUNCTION receivables.forbid_mutation();
CREATE TRIGGER receipt_no_truncate BEFORE TRUNCATE ON receivables.receipt
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();

-- ---------- RCT-02 / OQ-01: the number series gains the receipt kind ----------
-- A receipt series is keyed like the others (property, collecting entity, kind, financial year) and shares the tenant-wide
-- prefix rule per tax registration (OQ-69). 0030's inline check is replaced (forward only; 0030 is not edited).
ALTER TABLE receivables.number_series DROP CONSTRAINT number_series_series_check;
ALTER TABLE receivables.number_series ADD CONSTRAINT number_series_series_check
  CHECK (series IN ('invoice', 'opening', 'receipt'));

-- ---------- ADR-0015: the ledger gains the payment entry types ----------
-- payment_received from slice 2; payment_reversed (slice 5), cheque_bounced and allocation_cleared (slice 3) are named now so
-- those slices change no check. 0030's inline check is replaced (forward only).
ALTER TABLE receivables.ledger_entry DROP CONSTRAINT ledger_entry_entry_type_check;
ALTER TABLE receivables.ledger_entry ADD CONSTRAINT ledger_entry_entry_type_check CHECK (entry_type IN (
  'opening_due', 'opening_advance', 'invoice_posted', 'invoice_cancelled', 'credit_applied', 'credit_reversed',
  'payment_received', 'payment_reversed', 'cheque_bounced', 'allocation_cleared'));

-- ---------- Row-level security (ADR-0004) ----------
ALTER TABLE receivables.receipt ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.receipt FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON receivables.receipt
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.receipt AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- ---------- Grants ----------
-- The runtime role reads, inserts and updates (to cancel, slices 3 and 5); it never deletes a receipt (BR-MNY-03). The system and
-- reporting roles get nothing until the reporting views exist (I8).
REVOKE DELETE ON receivables.receipt FROM ps_app;
REVOKE ALL ON receivables.receipt FROM ps_system;
REVOKE ALL ON receivables.receipt FROM ps_readonly;
