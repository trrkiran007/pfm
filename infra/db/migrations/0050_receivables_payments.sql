-- 0050_receivables_payments: payments, their allocations to invoices and the approvals a payment waits for (PAY-04, PAY-06,
-- BR-PAY-04, BR-PAY-06, BR-PAY-07, BR-MNY-01, BR-MNY-03, OQ-05, OQ-07, OQ-102, OQ-105, OQ-106, OQ-114; ADR-0011, ADR-0015;
-- I5 slice 2). Runs as ps_migrator. Touches only the receivables schema.
-- Money is bigint paise (BR-MNY-01). A payment belongs to one billable account (OQ-102). Its substance is written once and never
-- changes for any role (BR-MNY-03); only its state moves, along the ADR-0011 machines of its kind, and corrections are reversals.
-- A payment in pending_confirmation has approval rows only: no allocation, ledger row, number or receipt (ADR-0011 ruling 1).
-- Cross-context references (the recorder) are UUIDs without foreign keys (CLAUDE.md section 5); intra-context references are
-- composite keys that include the property and, where it matters, the account (BR-ACC-01, ADR-0015).

-- ---------- Payment ----------
CREATE TABLE receivables.payment (
  id                    uuid        PRIMARY KEY,
  tenant_id             uuid        NOT NULL,
  property_id           uuid        NOT NULL,
  account_id            uuid        NOT NULL,
  -- The collecting entity in force when the payment was recorded (BR-RWA-01).
  collecting_entity_id  uuid        NOT NULL,
  channel               text        NOT NULL CHECK (channel IN ('offline', 'online')),
  -- PAY-04 offline modes, and `online` for gateway payments (slice 4).
  mode                  text        NOT NULL CHECK (mode IN ('cash', 'cheque', 'bank_transfer', 'upi', 'demand_draft', 'online')),
  -- The states of the three ADR-0011 machines (online, offline, cheque).
  state                 text        NOT NULL CHECK (state IN (
                          'initiated', 'success', 'failed', 'pending_confirmation', 'rejected', 'reversed',
                          'received', 'deposited', 'cleared', 'bounced')),
  amount_minor          bigint      NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 9007199254740991),
  -- BR-PAY-06 / BR-MNY-06: the property-local date of the payment.
  payment_date          date        NOT NULL,
  reference             text        CHECK (reference IS NULL OR char_length(reference) BETWEEN 1 AND 100),
  bank_name             text        CHECK (bank_name IS NULL OR char_length(bank_name) BETWEEN 1 AND 100),
  -- PAY-04: the object key of an instrument photo from a signed upload (UUID-based keys only, API-07).
  instrument_upload_key text        CHECK (instrument_upload_key IS NULL OR instrument_upload_key ~ '^[a-z0-9][a-z0-9/._-]{0,299}$'),
  -- The staff user who recorded it (identity reference, no foreign key).
  recorded_by           uuid,
  -- Review m11: the approval limits in force when it was recorded (BR-PAY-07 cash limit, BR-PAY-06 days).
  cash_limit_minor      bigint      CHECK (cash_limit_minor IS NULL OR (cash_limit_minor >= 0 AND cash_limit_minor <= 9007199254740991)),
  backdate_limit_days   integer     CHECK (backdate_limit_days IS NULL OR backdate_limit_days BETWEEN 0 AND 365),
  -- PAY-06 / OQ-114: the invoice-level allocation staff asked for, applied when the payment posts; null allocates oldest due
  -- first (BR-PAY-04). Amounts are paise as digit strings.
  manual_allocation     jsonb       CHECK (manual_allocation IS NULL OR jsonb_typeof(manual_allocation) = 'array'),
  -- The instant the payment posted (allocations, ledger and receipt); none while it waits or once it is declined.
  posted_at             timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_by            uuid,
  deleted_at            timestamptz CHECK (deleted_at IS NULL),
  version               integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  CONSTRAINT payment_channel_mode CHECK ((channel = 'online') = (mode = 'online')),
  CONSTRAINT payment_posted_when CHECK (
    (posted_at IS NULL) = (state IN ('initiated', 'failed', 'pending_confirmation', 'rejected'))),
  UNIQUE (tenant_id, property_id, id),
  -- An allocation and a receipt name the payment with its account (ADR-0015: the account lock protects them).
  UNIQUE (tenant_id, property_id, account_id, id),
  CONSTRAINT payment_account_same_property
    FOREIGN KEY (tenant_id, property_id, account_id) REFERENCES receivables.billable_account (tenant_id, property_id, id),
  CONSTRAINT payment_entity_same_property
    FOREIGN KEY (tenant_id, property_id, collecting_entity_id)
    REFERENCES receivables.collecting_entity (tenant_id, property_id, id)
);
CREATE INDEX payment_account_idx ON receivables.payment (account_id, created_at);
CREATE INDEX payment_property_state_idx ON receivables.payment (tenant_id, property_id, state);

-- BR-MNY-03 / ADR-0011: the substance of a payment is fixed when it is written; its posting instant is fixed once set; its state
-- moves only along the machine of its kind. Refused for every role (check_violation).
CREATE FUNCTION receivables.payment_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  legal boolean;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.property_id IS DISTINCT FROM OLD.property_id
    OR NEW.account_id IS DISTINCT FROM OLD.account_id
    OR NEW.collecting_entity_id IS DISTINCT FROM OLD.collecting_entity_id
    OR NEW.channel IS DISTINCT FROM OLD.channel
    OR NEW.mode IS DISTINCT FROM OLD.mode
    OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor
    OR NEW.payment_date IS DISTINCT FROM OLD.payment_date
    OR NEW.reference IS DISTINCT FROM OLD.reference
    OR NEW.bank_name IS DISTINCT FROM OLD.bank_name
    OR NEW.instrument_upload_key IS DISTINCT FROM OLD.instrument_upload_key
    OR NEW.recorded_by IS DISTINCT FROM OLD.recorded_by
    OR NEW.cash_limit_minor IS DISTINCT FROM OLD.cash_limit_minor
    OR NEW.backdate_limit_days IS DISTINCT FROM OLD.backdate_limit_days
    OR NEW.manual_allocation IS DISTINCT FROM OLD.manual_allocation
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
    OR NEW.created_by IS DISTINCT FROM OLD.created_by
  THEN
    RAISE EXCEPTION 'receivables.payment: the substance of a payment is fixed (BR-MNY-03); post a reversal instead'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.posted_at IS NOT NULL AND NEW.posted_at IS DISTINCT FROM OLD.posted_at THEN
    RAISE EXCEPTION 'receivables.payment: the posting instant is fixed once set (BR-MNY-03)' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF OLD.channel = 'online' THEN
      legal := (OLD.state, NEW.state) IN (('initiated', 'success'), ('initiated', 'failed'), ('success', 'reversed'));
    ELSIF OLD.mode = 'cheque' THEN
      legal := (OLD.state, NEW.state) IN (
        ('pending_confirmation', 'received'), ('pending_confirmation', 'rejected'), ('received', 'deposited'),
        ('deposited', 'cleared'), ('deposited', 'bounced'), ('cleared', 'reversed'));
    ELSE
      legal := (OLD.state, NEW.state) IN (
        ('pending_confirmation', 'success'), ('pending_confirmation', 'rejected'), ('success', 'reversed'));
    END IF;
    IF NOT legal THEN
      RAISE EXCEPTION 'receivables.payment: % to % is not a transition of this payment (ADR-0011)', OLD.state, NEW.state
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER payment_guard BEFORE UPDATE ON receivables.payment
  FOR EACH ROW EXECUTE FUNCTION receivables.payment_guard();
-- BR-MNY-03: a payment is never deleted, by any role.
CREATE TRIGGER payment_no_delete BEFORE DELETE ON receivables.payment
  FOR EACH ROW EXECUTE FUNCTION receivables.forbid_mutation();
CREATE TRIGGER payment_no_truncate BEFORE TRUNCATE ON receivables.payment
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();

-- ---------- Payment allocation (OQ-114): append-only; a reversal is a new row ----------
-- The invoice-level amount is the truth (it moves invoice.amount_paid_minor in the same transaction); line_breakdown is its
-- derived split over the invoice lines, [{"lineId": uuid, "amountMinor": "digits"}], summing to it. A provisional row is a
-- cheque's allocation before clearance (OQ-05, slice 3): it counts for BR-BIL-08 without changing the paid amount.
CREATE TABLE receivables.payment_allocation (
  id              uuid        PRIMARY KEY,
  tenant_id       uuid        NOT NULL,
  property_id     uuid        NOT NULL,
  account_id      uuid        NOT NULL,
  payment_id      uuid        NOT NULL,
  invoice_id      uuid        NOT NULL,
  amount_minor    bigint      NOT NULL,
  line_breakdown  jsonb       NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(line_breakdown) = 'array'),
  provisional     boolean     NOT NULL DEFAULT false,
  reverses_id     uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- Common columns (BRD section 8). The row is append-only, so these keep their first values.
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz CHECK (deleted_at IS NULL),
  version         integer     NOT NULL DEFAULT 1,
  CHECK ((reverses_id IS NULL AND amount_minor > 0) OR (reverses_id IS NOT NULL AND amount_minor < 0)),
  UNIQUE (tenant_id, property_id, id),
  UNIQUE (tenant_id, property_id, payment_id, invoice_id, id),
  CONSTRAINT payment_allocation_payment_same_account
    FOREIGN KEY (tenant_id, property_id, account_id, payment_id)
    REFERENCES receivables.payment (tenant_id, property_id, account_id, id),
  CONSTRAINT payment_allocation_invoice_same_account
    FOREIGN KEY (tenant_id, property_id, account_id, invoice_id)
    REFERENCES receivables.invoice (tenant_id, property_id, account_id, id),
  -- A reversal names an allocation of the same payment and invoice.
  CONSTRAINT payment_allocation_reverses_same
    FOREIGN KEY (tenant_id, property_id, payment_id, invoice_id, reverses_id)
    REFERENCES receivables.payment_allocation (tenant_id, property_id, payment_id, invoice_id, id)
);
-- One allocation per payment, invoice and kind (provisional or effective); each reversed at most once.
CREATE UNIQUE INDEX payment_allocation_once ON receivables.payment_allocation (payment_id, invoice_id, provisional)
  WHERE reverses_id IS NULL;
CREATE UNIQUE INDEX payment_allocation_reversed_once ON receivables.payment_allocation (reverses_id)
  WHERE reverses_id IS NOT NULL;
CREATE INDEX payment_allocation_invoice_idx ON receivables.payment_allocation (invoice_id);

CREATE TRIGGER payment_allocation_append_only BEFORE UPDATE OR DELETE ON receivables.payment_allocation
  FOR EACH ROW EXECUTE FUNCTION receivables.forbid_mutation();
CREATE TRIGGER payment_allocation_no_truncate BEFORE TRUNCATE ON receivables.payment_allocation
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();

-- ---------- Payment approval (OQ-07, BR-PAY-06, BR-PAY-07): one row per approval a payment waits for ----------
CREATE TABLE receivables.payment_approval (
  id           uuid        PRIMARY KEY,
  tenant_id    uuid        NOT NULL,
  property_id  uuid        NOT NULL,
  payment_id   uuid        NOT NULL,
  kind         text        NOT NULL CHECK (kind IN ('cash_limit', 'backdate', 'reversal')),
  decision     text        CHECK (decision IS NULL OR decision IN ('approved', 'rejected')),
  reason       text        CHECK (reason IS NULL OR char_length(reason) BETWEEN 1 AND 500),
  -- The staff user who decided (identity reference, no foreign key) and when.
  decided_by   uuid,
  decided_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid,
  updated_by   uuid,
  deleted_at   timestamptz CHECK (deleted_at IS NULL),
  version      integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  CONSTRAINT payment_approval_decided_shape CHECK (
    (decision IS NULL) = (decided_by IS NULL) AND (decision IS NULL) = (decided_at IS NULL)),
  -- OQ-07: a rejection always carries its reason.
  CONSTRAINT payment_approval_reject_reason CHECK (decision IS DISTINCT FROM 'rejected' OR reason IS NOT NULL),
  UNIQUE (tenant_id, property_id, id),
  CONSTRAINT payment_approval_payment_same_property
    FOREIGN KEY (tenant_id, property_id, payment_id) REFERENCES receivables.payment (tenant_id, property_id, id)
);
-- OQ-07: a payment needing both approvals has one row of each kind; a reversal (slice 5) may be requested again.
CREATE UNIQUE INDEX payment_approval_one_per_kind ON receivables.payment_approval (payment_id, kind)
  WHERE kind <> 'reversal';

-- OQ-07: a decision is given once and is then fixed; what an approval is for never changes.
CREATE FUNCTION receivables.payment_approval_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.property_id IS DISTINCT FROM OLD.property_id
    OR NEW.payment_id IS DISTINCT FROM OLD.payment_id
    OR NEW.kind IS DISTINCT FROM OLD.kind
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'receivables.payment_approval: what an approval is for never changes (OQ-07)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.decision IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'receivables.payment_approval: a decided approval is fixed (OQ-07)' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER payment_approval_guard BEFORE UPDATE ON receivables.payment_approval
  FOR EACH ROW EXECUTE FUNCTION receivables.payment_approval_guard();
CREATE TRIGGER payment_approval_no_delete BEFORE DELETE ON receivables.payment_approval
  FOR EACH ROW EXECUTE FUNCTION receivables.forbid_mutation();
CREATE TRIGGER payment_approval_no_truncate BEFORE TRUNCATE ON receivables.payment_approval
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();

-- ---------- Row-level security (ADR-0004) ----------
DO $$
DECLARE
  t text;
  property_scoped text[] := ARRAY['payment', 'payment_allocation', 'payment_approval'];
BEGIN
  FOREACH t IN ARRAY property_scoped LOOP
    EXECUTE format('ALTER TABLE receivables.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE receivables.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON receivables.%I USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id())', t);
    EXECUTE format(
      'CREATE POLICY property_scope ON receivables.%I AS RESTRICTIVE USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id()) WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())', t);
  END LOOP;
END
$$;

-- ---------- Grants ----------
-- The runtime role never deletes a payment or an approval (BR-MNY-03, BR-ACC-04); allocations are insert-and-read only. The
-- system and reporting roles get nothing until the reporting views exist (I8); each table is revoked by name (see 0029).
REVOKE DELETE ON receivables.payment, receivables.payment_approval FROM ps_app;
REVOKE UPDATE, DELETE ON receivables.payment_allocation FROM ps_app;
REVOKE ALL ON receivables.payment, receivables.payment_allocation, receivables.payment_approval FROM ps_system;
REVOKE ALL ON receivables.payment, receivables.payment_allocation, receivables.payment_approval FROM ps_readonly;
