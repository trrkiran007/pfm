-- 0031_receivables_invoices: invoices and their lines (BIL-07, BIL-08, BIL-09, BIL-10; BR-MNY-02, BR-MNY-03, BR-MNY-05,
-- BR-BIL-01, OQ-03, OQ-72; ADR-0011, ADR-0015).
-- Runs as ps_migrator. Touches only the receivables schema; btree_gist is installed by 0001.
-- Money is bigint paise (BR-MNY-01). A number exists exactly while the invoice is not a draft (BR-MNY-05).
-- Cross-context references (unit, member) are UUIDs without foreign keys (CLAUDE.md section 5); intra-context references
-- are composite keys that include the property, so a row can never point at another property (BR-ACC-01).

-- ---------- Invoice (BIL-07, BIL-09): the settlement fields change after posting, the substance never does ----------
CREATE TABLE receivables.invoice (
  id                       uuid        PRIMARY KEY,
  tenant_id                uuid        NOT NULL,
  property_id              uuid        NOT NULL,
  account_id               uuid        NOT NULL,
  -- Set exactly when the invoice is posted (BR-MNY-05): the series it was numbered from, its sequence and the year.
  number_series_id         uuid,
  sequence_no              integer     CHECK (sequence_no BETWEEN 1 AND 999999),
  -- Display only (ADR-0008): PREFIX/YYYY/NNNNNN, at most 16 characters (OQ-69, OQ-82).
  number                   text,
  financial_year           smallint    CHECK (financial_year BETWEEN 2000 AND 2999),
  -- BR-RWA-01: the entity in force on the issue date, snapshotted; it never changes.
  collecting_entity_id     uuid        NOT NULL,
  entity_legal_name        text        NOT NULL CHECK (char_length(entity_legal_name) BETWEEN 1 AND 200),
  entity_tax_registration  text        CHECK (entity_tax_registration IS NULL OR char_length(entity_tax_registration) = 15),
  source                   text        NOT NULL CHECK (source IN ('ad_hoc', 'recurring', 'opening')),
  -- OQ-03: a recurring invoice names its plan and its period (the plan table arrives in slice 4, so no foreign key yet).
  fee_plan_id              uuid,
  period_start             date,
  period_end               date,
  status                   text        NOT NULL CHECK (status IN ('draft', 'posted', 'partially_paid', 'paid', 'cancelled')),
  issue_date               date,
  due_date                 date,
  subtotal_minor           bigint      NOT NULL CHECK (subtotal_minor >= 0),
  tax_minor                bigint      NOT NULL CHECK (tax_minor >= 0),
  round_off_minor          bigint      NOT NULL DEFAULT 0,
  total_minor              bigint      NOT NULL,
  amount_paid_minor        bigint      NOT NULL DEFAULT 0,
  -- BR-MNY-04: shown apart from the total; never part of it.
  previous_balance_minor   bigint      NOT NULL DEFAULT 0 CHECK (previous_balance_minor >= 0),
  -- OQ-78: the bill-to person is an id; the name is sealed under that member's subject key (ADR-0014) and nowhere in clear.
  bill_to_member_id        uuid,
  bill_to_sealed           bytea,
  cancelled_at             timestamptz,
  cancel_reason            text        CHECK (cancel_reason IS NULL OR char_length(cancel_reason) BETWEEN 1 AND 300),
  -- Common columns (BRD section 8).
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  created_by               uuid,
  updated_by               uuid,
  deleted_at               timestamptz CHECK (deleted_at IS NULL),
  version                  integer     NOT NULL DEFAULT 1,
  CONSTRAINT invoice_number_iff_posted CHECK ((status = 'draft') = (number IS NULL)),
  CONSTRAINT invoice_numbering_fields CHECK (
    (number IS NULL) = (number_series_id IS NULL)
    AND (number IS NULL) = (sequence_no IS NULL)
    AND (number IS NULL) = (financial_year IS NULL)),
  CONSTRAINT invoice_number_format CHECK (number IS NULL OR number ~ '^[A-Z0-9-]{1,4}/[0-9]{4}/[0-9]{6}$'),
  -- BR-MNY-02: the total is the sum of the rounded lines and the round-off line.
  CONSTRAINT invoice_total_is_sum CHECK (total_minor = subtotal_minor + tax_minor + round_off_minor),
  -- OQ-72: a posted invoice is never zero.
  CONSTRAINT invoice_total_positive CHECK (status = 'draft' OR total_minor > 0),
  CONSTRAINT invoice_paid_within_total CHECK (amount_paid_minor >= 0 AND amount_paid_minor <= total_minor),
  CONSTRAINT invoice_dates CHECK (
    status = 'draft' OR (issue_date IS NOT NULL AND due_date IS NOT NULL AND due_date >= issue_date)),
  CONSTRAINT invoice_cancel_fields CHECK (
    (status = 'cancelled') = (cancelled_at IS NOT NULL)
    AND (cancelled_at IS NULL) = (cancel_reason IS NULL)),
  CONSTRAINT invoice_bill_to_pair CHECK ((bill_to_member_id IS NULL) = (bill_to_sealed IS NULL)),
  -- BIL-10 / BR-BIL-08: a cancellation is refused while anything was paid; a cancelled invoice keeps nothing paid.
  CONSTRAINT invoice_cancelled_unpaid CHECK (status <> 'cancelled' OR amount_paid_minor = 0),
  CONSTRAINT invoice_recurring_has_period CHECK (
    source <> 'recurring' OR (period_start IS NOT NULL AND period_end IS NOT NULL AND period_end >= period_start)),
  UNIQUE (tenant_id, property_id, id),
  -- M4: a credit application names its invoice with the same property and the same account.
  UNIQUE (tenant_id, property_id, account_id, id),
  -- BR-MNY-05: a sequence is used once per series; the series row lock makes it gapless.
  UNIQUE (number_series_id, sequence_no),
  CONSTRAINT invoice_account_same_property
    FOREIGN KEY (tenant_id, property_id, account_id) REFERENCES receivables.billable_account (tenant_id, property_id, id),
  CONSTRAINT invoice_entity_same_property
    FOREIGN KEY (tenant_id, property_id, collecting_entity_id) REFERENCES receivables.collecting_entity (tenant_id, property_id, id),
  CONSTRAINT invoice_series_same_property
    FOREIGN KEY (tenant_id, property_id, number_series_id) REFERENCES receivables.number_series (tenant_id, property_id, id)
);
CREATE INDEX invoice_account_idx ON receivables.invoice (account_id, status);

-- BR-BIL-01 / OQ-03: one non-cancelled recurring invoice per account, plan and period; a cancelled one may be regenerated.
CREATE UNIQUE INDEX invoice_recurring_once ON receivables.invoice (account_id, fee_plan_id, period_start, period_end)
  WHERE source = 'recurring' AND status <> 'cancelled';
-- OQ-72: no overlapping non-cancelled recurring period for an account (adjacent periods do not overlap).
ALTER TABLE receivables.invoice ADD CONSTRAINT invoice_recurring_no_overlap
  EXCLUDE USING gist (account_id WITH =, daterange(period_start, period_end, '[]') WITH &&)
  WHERE (source = 'recurring' AND status <> 'cancelled');

-- ADR-0011 / BR-MNY-03: after posting only the settlement, the cancellation and the version may change. The substance
-- (what was billed, to whom, under which number and entity) is frozen. A cancelled invoice is terminal.
CREATE FUNCTION receivables.invoice_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  -- BIL-09: a cancelled invoice is terminal and every one of its columns is fixed (its reason and its date included).
  IF OLD.status = 'cancelled' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'receivables.invoice: cancelled is terminal (ADR-0011); a cancelled invoice is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  -- A posted invoice never becomes a draft again.
  IF NEW.status = 'draft' AND OLD.status <> 'draft' THEN
    RAISE EXCEPTION 'receivables.invoice: a posted invoice cannot return to draft (BR-MNY-05)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.number IS NOT NULL AND (
       NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.property_id IS DISTINCT FROM OLD.property_id
    OR NEW.account_id IS DISTINCT FROM OLD.account_id
    OR NEW.number_series_id IS DISTINCT FROM OLD.number_series_id
    OR NEW.sequence_no IS DISTINCT FROM OLD.sequence_no
    OR NEW.number IS DISTINCT FROM OLD.number
    OR NEW.financial_year IS DISTINCT FROM OLD.financial_year
    OR NEW.collecting_entity_id IS DISTINCT FROM OLD.collecting_entity_id
    OR NEW.entity_legal_name IS DISTINCT FROM OLD.entity_legal_name
    OR NEW.entity_tax_registration IS DISTINCT FROM OLD.entity_tax_registration
    OR NEW.source IS DISTINCT FROM OLD.source
    OR NEW.fee_plan_id IS DISTINCT FROM OLD.fee_plan_id
    OR NEW.period_start IS DISTINCT FROM OLD.period_start
    OR NEW.period_end IS DISTINCT FROM OLD.period_end
    OR NEW.issue_date IS DISTINCT FROM OLD.issue_date
    OR NEW.due_date IS DISTINCT FROM OLD.due_date
    OR NEW.subtotal_minor IS DISTINCT FROM OLD.subtotal_minor
    OR NEW.tax_minor IS DISTINCT FROM OLD.tax_minor
    OR NEW.round_off_minor IS DISTINCT FROM OLD.round_off_minor
    OR NEW.total_minor IS DISTINCT FROM OLD.total_minor
    OR NEW.previous_balance_minor IS DISTINCT FROM OLD.previous_balance_minor
    OR NEW.bill_to_member_id IS DISTINCT FROM OLD.bill_to_member_id
    OR NEW.bill_to_sealed IS DISTINCT FROM OLD.bill_to_sealed
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  ) THEN
    RAISE EXCEPTION 'receivables.invoice: a posted invoice is immutable; only settlement and cancellation change (BR-MNY-03)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER invoice_guard BEFORE UPDATE ON receivables.invoice
  FOR EACH ROW EXECUTE FUNCTION receivables.invoice_guard();
-- BR-MNY-03: an invoice is never deleted, by any role (corrections are cancellations).
CREATE TRIGGER invoice_no_delete BEFORE DELETE ON receivables.invoice
  FOR EACH ROW EXECUTE FUNCTION receivables.forbid_mutation();
CREATE TRIGGER invoice_no_truncate BEFORE TRUNCATE ON receivables.invoice
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();

-- ---------- Invoice lines (BIL-07, BR-MNY-02): append-only, written with their invoice ----------
CREATE TABLE receivables.invoice_line (
  id              uuid        PRIMARY KEY,
  tenant_id       uuid        NOT NULL,
  property_id     uuid        NOT NULL,
  invoice_id      uuid        NOT NULL,
  position        smallint    NOT NULL CHECK (position >= 1),
  kind            text        NOT NULL CHECK (kind IN ('charge', 'round_off')),
  description     text        NOT NULL CHECK (char_length(description) BETWEEN 1 AND 200),
  hsn_sac         text        CHECK (hsn_sac IS NULL OR hsn_sac ~ '^[0-9]{2,8}$'),
  tax_rate_bp     integer     NOT NULL CHECK (tax_rate_bp BETWEEN 0 AND 10000),
  amount_minor    bigint      NOT NULL,
  tax_minor       bigint      NOT NULL CHECK (tax_minor >= 0),
  cgst_minor      bigint      NOT NULL CHECK (cgst_minor >= 0),
  sgst_minor      bigint      NOT NULL CHECK (sgst_minor >= 0),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz CHECK (deleted_at IS NULL),
  version         integer     NOT NULL DEFAULT 1,
  -- A charge is positive and taxed; the round-off line is untaxed and may be negative (BR-MNY-02).
  CONSTRAINT invoice_line_shape CHECK (
    (kind = 'charge' AND amount_minor > 0)
    OR (kind = 'round_off' AND tax_rate_bp = 0 AND tax_minor = 0 AND cgst_minor = 0 AND sgst_minor = 0)),
  -- OQ-70: CGST and SGST split the rounded tax with nothing lost.
  CONSTRAINT invoice_line_tax_split CHECK (tax_minor = cgst_minor + sgst_minor),
  UNIQUE (tenant_id, property_id, id),
  UNIQUE (invoice_id, position),
  CONSTRAINT invoice_line_invoice_same_property
    FOREIGN KEY (tenant_id, property_id, invoice_id) REFERENCES receivables.invoice (tenant_id, property_id, id)
);
CREATE TRIGGER invoice_line_append_only BEFORE UPDATE OR DELETE ON receivables.invoice_line
  FOR EACH ROW EXECUTE FUNCTION receivables.forbid_mutation();
CREATE TRIGGER invoice_line_no_truncate BEFORE TRUNCATE ON receivables.invoice_line
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();

-- BR-MNY-03 / ADR-0015 (M3): the lines of an invoice are written while the invoice is still a draft, by the posting
-- transaction, before the same transaction promotes it to posted. Any other insert is refused by this trigger, so a
-- line cannot be added to a posted or cancelled invoice by any role. The draft is the parent row the trigger reads.
CREATE FUNCTION receivables.invoice_line_parent_draft() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  parent_status text;
BEGIN
  SELECT status INTO parent_status FROM receivables.invoice
   WHERE tenant_id = NEW.tenant_id AND property_id = NEW.property_id AND id = NEW.invoice_id;
  IF parent_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'receivables.invoice_line: lines are fixed with their invoice; a line is written only while the invoice is a draft (BR-MNY-03)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER invoice_line_parent_draft BEFORE INSERT ON receivables.invoice_line
  FOR EACH ROW EXECUTE FUNCTION receivables.invoice_line_parent_draft();

-- M4 (ADR-0015): a credit application names an invoice of its own account and property (the composite key is the
-- account's). Slice 1 applications name no invoice yet; the two slice-1 tests that insert applications insert a real
-- invoice first.
ALTER TABLE receivables.credit_application ADD CONSTRAINT credit_application_invoice_same_account
  FOREIGN KEY (tenant_id, property_id, account_id, invoice_id)
  REFERENCES receivables.invoice (tenant_id, property_id, account_id, id);

-- ---------- Row-level security (ADR-0004) ----------
DO $$
DECLARE
  t text;
  property_scoped text[] := ARRAY['invoice', 'invoice_line'];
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

-- ---------- Grants: no role deletes an invoice; lines are insert and read only; reporting has no access until I8 ----------
REVOKE DELETE ON receivables.invoice FROM ps_app;
REVOKE UPDATE, DELETE ON receivables.invoice_line FROM ps_app;
REVOKE ALL ON receivables.invoice, receivables.invoice_line FROM ps_system;
-- A default privilege does not reach a table that already exists, so the reporting role is revoked table by table.
REVOKE ALL ON receivables.invoice, receivables.invoice_line FROM ps_readonly;
