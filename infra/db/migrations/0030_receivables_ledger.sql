-- 0030_receivables_ledger: billable accounts, the append-only ledger, advance credit lots and their applications,
-- and gapless number series (BR-MNY-03, BR-MNY-04, BR-MNY-05, BIL-12, ADM-04, OQ-01, OQ-69, OQ-71; ADR-0015).
-- Runs as ps_migrator. Touches only the `receivables` schema. Schema and constraints only: the posting engine
-- arrives in I4 slice 2 and credit application in slice 3.
-- Money is integer minor units (paise) in bigint everywhere (BR-MNY-01).

-- ---------- Billable account (OQ-71): the balance holder of one unit or one member ----------
-- balance_minor is unpaid dues; advance_balance_minor is unapplied credit, kept apart and never netted.
-- Both are caches of the ledger (BR-MNY-04), rewritten by the posting engine in the same transaction as the entry.
CREATE TABLE receivables.billable_account (
  id                    uuid        PRIMARY KEY,
  tenant_id             uuid        NOT NULL,
  property_id           uuid        NOT NULL,
  -- Exactly one party: a unit (property-registry reference) or a member (residency reference), no foreign keys.
  unit_id               uuid,
  member_id             uuid,
  balance_minor         bigint      NOT NULL DEFAULT 0 CHECK (balance_minor >= 0),
  advance_balance_minor bigint      NOT NULL DEFAULT 0 CHECK (advance_balance_minor >= 0),
  ledger_seq            bigint      NOT NULL DEFAULT 0 CHECK (ledger_seq >= 0),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_by            uuid,
  deleted_at            timestamptz,
  version               integer     NOT NULL DEFAULT 1,
  CHECK ((unit_id IS NULL) <> (member_id IS NULL)),
  UNIQUE (tenant_id, property_id, id)
);
-- One account per billable party (BIL-03, OQ-64).
CREATE UNIQUE INDEX billable_account_per_unit ON receivables.billable_account (tenant_id, property_id, unit_id)
  WHERE unit_id IS NOT NULL;
CREATE UNIQUE INDEX billable_account_per_member ON receivables.billable_account (tenant_id, property_id, member_id)
  WHERE member_id IS NOT NULL;

-- ---------- Ledger (BR-MNY-03, BR-MNY-04): append-only, one row per financial change ----------
CREATE TABLE receivables.ledger_entry (
  id             uuid        PRIMARY KEY,
  tenant_id      uuid        NOT NULL,
  property_id    uuid        NOT NULL,
  account_id     uuid        NOT NULL,
  seq            bigint      NOT NULL CHECK (seq > 0),
  -- BR-MNY-06: the property-local date of the change, given by the writer. No default: the database day is not local.
  business_date  date        NOT NULL,
  entry_type     text        NOT NULL CHECK (entry_type IN (
                   'opening_due', 'opening_advance', 'invoice_posted', 'invoice_cancelled',
                   'credit_applied', 'credit_reversed')),
  balance_delta  bigint      NOT NULL,
  advance_delta  bigint      NOT NULL,
  balance_after  bigint      NOT NULL CHECK (balance_after >= 0),
  advance_after  bigint      NOT NULL CHECK (advance_after >= 0),
  ref_type       text        NOT NULL CHECK (char_length(ref_type) BETWEEN 1 AND 40),
  ref_id         uuid        NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  -- Common columns (BRD section 8). The row is append-only, so these keep their first values.
  updated_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid,
  updated_by     uuid,
  deleted_at     timestamptz CHECK (deleted_at IS NULL),
  version        integer     NOT NULL DEFAULT 1,
  CHECK (balance_delta <> 0 OR advance_delta <> 0),
  UNIQUE (tenant_id, property_id, id),
  UNIQUE (account_id, seq),
  -- m6: a reference posts one entry of each type per account (an invoice's posting and its cancellation differ in type).
  CONSTRAINT ledger_entry_ref_once UNIQUE (account_id, entry_type, ref_id),
  CONSTRAINT ledger_entry_account_same_property
    FOREIGN KEY (tenant_id, property_id, account_id) REFERENCES receivables.billable_account (tenant_id, property_id, id)
);

-- ---------- Number series (BR-MNY-05, ADM-04, OQ-01, OQ-69) ----------
-- Keyed by property, collecting entity, series kind and financial year (OQ-01). The row is locked FOR UPDATE by the
-- posting transaction, last in the lock order, and next_number is advanced there. Never a database sequence.
CREATE TABLE receivables.number_series (
  id                    uuid        PRIMARY KEY,
  tenant_id             uuid        NOT NULL,
  property_id           uuid        NOT NULL,
  collecting_entity_id  uuid        NOT NULL,
  series                text        NOT NULL CHECK (series IN ('invoice', 'opening')),
  -- Start year of the financial year (April 2026 to March 2027 is 2026).
  financial_year        smallint    NOT NULL CHECK (financial_year BETWEEN 2000 AND 2999),
  -- Copy of the entity's tax registration at creation, so the tenant-wide prefix rule can be a plain index (OQ-69).
  tax_registration      text        CHECK (tax_registration IS NULL OR char_length(tax_registration) = 15),
  prefix                text        NOT NULL CHECK (prefix ~ '^[A-Z0-9-]{1,4}$'),
  next_number           integer     NOT NULL DEFAULT 1 CHECK (next_number BETWEEN 1 AND 1000000),
  first_used_at         timestamptz,
  -- Set only when the entity's change is cancelled before any number was issued; a retired series holds no prefix.
  retired_at            timestamptz,
  CONSTRAINT number_series_retired_only_unused CHECK (retired_at IS NULL OR first_used_at IS NULL),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_by            uuid,
  -- A financial row is never deleted, softly or otherwise (BR-ACC-04, CLAUDE.md section 6): retired_at is the only exit.
  deleted_at            timestamptz CHECK (deleted_at IS NULL),
  version               integer     NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, property_id, id),
  CONSTRAINT number_series_one_per_year UNIQUE (property_id, collecting_entity_id, series, financial_year),
  CONSTRAINT number_series_entity_same_property
    FOREIGN KEY (tenant_id, property_id, collecting_entity_id)
    REFERENCES receivables.collecting_entity (tenant_id, property_id, id)
);
-- OQ-69 / M5: a prefix is unique per tax registration and financial year within the tenant, across both series kinds,
-- so an invoice and an opening series of one year can never print the same number. Entities without a registration
-- share the empty key (OQ-83). Enforced here so property-scoped RLS cannot hide a clash from it. The index sees stored
-- rows only: a prefix that will be carried into a year (OQ-84) is checked by the application under a lock per
-- registration.
CREATE UNIQUE INDEX number_series_prefix_per_registration
  ON receivables.number_series (tenant_id, COALESCE(tax_registration, ''), financial_year, prefix)
  WHERE retired_at IS NULL;

-- m4 (OQ-68, BR-MNY-05): once a number has been issued, the prefix, financial year, entity and registration are fixed,
-- next_number never goes back and first_used_at never clears. Before the first use every one of them may still be
-- edited (ADM-04), so the guard starts at the first use.
CREATE FUNCTION receivables.number_series_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.first_used_at IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.first_used_at IS NULL THEN
    RAISE EXCEPTION 'receivables.number_series: the first use is never cleared (OQ-68)' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.next_number < OLD.next_number THEN
    RAISE EXCEPTION 'receivables.number_series: next_number never decreases after the first use (BR-MNY-05)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.prefix <> OLD.prefix THEN
    RAISE EXCEPTION 'receivables.number_series: the prefix is fixed after the first use (OQ-68)' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.financial_year <> OLD.financial_year THEN
    RAISE EXCEPTION 'receivables.number_series: the financial year is fixed after the first use (OQ-68)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.collecting_entity_id <> OLD.collecting_entity_id THEN
    RAISE EXCEPTION 'receivables.number_series: the collecting entity is fixed after the first use (OQ-68)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.tax_registration IS DISTINCT FROM OLD.tax_registration THEN
    RAISE EXCEPTION 'receivables.number_series: the tax registration is fixed after the first use (OQ-69)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER number_series_guard BEFORE UPDATE ON receivables.number_series
  FOR EACH ROW EXECUTE FUNCTION receivables.number_series_guard();

-- m1 (OQ-69, OQ-83, OQ-84): the tenant-wide prefix read of a registration, under the caller's lock. The property
-- scope is cleared for this function only: it is saved on entry and set back before the function returns, and a
-- failure aborts the statement, so the transaction-local setting is restored by PostgreSQL on rollback to a savepoint
-- as well. (A SET clause on the function is refused for the migration role, so the save and restore are explicit.)
-- SECURITY INVOKER: it runs as the caller, so the tenant policy applies, and the explicit tenant filter names the tenant.
CREATE FUNCTION receivables.tenant_prefix_holders(p_tenant uuid, p_registration text)
  RETURNS TABLE (
    entity_id uuid, property_id uuid, effective_from text, effective_to text, start_month integer,
    series text, financial_year integer, prefix text)
  LANGUAGE plpgsql VOLATILE SECURITY INVOKER
AS $$
DECLARE
  saved_property text := current_setting('app.property_id', true);
BEGIN
  PERFORM set_config('app.property_id', '', true);
  RETURN QUERY
    SELECT e.id, e.property_id, e.effective_from::text, e.effective_to::text, b.financial_year_start_month::integer,
           n.series, n.financial_year::integer, n.prefix
      FROM receivables.number_series n
      JOIN receivables.collecting_entity e
        ON e.tenant_id = n.tenant_id AND e.property_id = n.property_id AND e.id = n.collecting_entity_id
      LEFT JOIN receivables.property_billing b ON b.tenant_id = n.tenant_id AND b.property_id = n.property_id
     WHERE n.tenant_id = p_tenant
       AND COALESCE(n.tax_registration, '') = p_registration
       AND n.retired_at IS NULL
     ORDER BY e.id, n.series, n.financial_year;
  PERFORM set_config('app.property_id', COALESCE(saved_property, ''), true);
END
$$;

-- ---------- Advance credit (BIL-12, OQ-71): immutable lots of unapplied credit ----------
CREATE TABLE receivables.advance_credit (
  id              uuid        PRIMARY KEY,
  tenant_id       uuid        NOT NULL,
  property_id     uuid        NOT NULL,
  account_id      uuid        NOT NULL,
  credit_on       date        NOT NULL,
  original_minor  bigint      NOT NULL CHECK (original_minor > 0),
  origin          text        NOT NULL CHECK (origin IN ('opening_advance', 'payment_overpayment')),
  ref_type        text        NOT NULL CHECK (char_length(ref_type) BETWEEN 1 AND 40),
  ref_id          uuid        NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- Common columns (BRD section 8). The row is immutable, so these keep their first values.
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz CHECK (deleted_at IS NULL),
  version         integer     NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, property_id, id),
  UNIQUE (tenant_id, property_id, account_id, id),
  CONSTRAINT advance_credit_account_same_property
    FOREIGN KEY (tenant_id, property_id, account_id) REFERENCES receivables.billable_account (tenant_id, property_id, id)
);
-- Oldest first (BR-BIL-05): credit date, then id.
CREATE INDEX advance_credit_oldest_first ON receivables.advance_credit (account_id, credit_on, id);

-- ---------- Credit application (ADR-0015): append-only; a reversal is a new row ----------
-- A positive amount applies credit to an invoice; a negative amount is the reversal of one application (OQ-62).
-- Invoice references are added with the invoice table (slice 2).
CREATE TABLE receivables.credit_application (
  id             uuid        PRIMARY KEY,
  tenant_id      uuid        NOT NULL,
  property_id    uuid        NOT NULL,
  account_id     uuid        NOT NULL,
  lot_id         uuid        NOT NULL,
  invoice_id     uuid        NOT NULL,
  reverses_id    uuid,
  amount_minor   bigint      NOT NULL,
  reason         text        CHECK (reason IS NULL OR char_length(reason) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  -- Common columns (BRD section 8). The row is append-only, so these keep their first values.
  updated_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid,
  updated_by     uuid,
  deleted_at     timestamptz CHECK (deleted_at IS NULL),
  version        integer     NOT NULL DEFAULT 1,
  CHECK ((reverses_id IS NULL AND amount_minor > 0) OR (reverses_id IS NOT NULL AND amount_minor < 0)),
  UNIQUE (tenant_id, property_id, id),
  UNIQUE (tenant_id, property_id, account_id, lot_id, id),
  CONSTRAINT credit_application_account_same_property
    FOREIGN KEY (tenant_id, property_id, account_id) REFERENCES receivables.billable_account (tenant_id, property_id, id),
  -- ADR-0015: a lot is protected by its account's lock, so it is applied only on that account, and a reversal (OQ-62)
  -- returns to the same account and lot as the application it reverses.
  CONSTRAINT credit_application_lot_same_account
    FOREIGN KEY (tenant_id, property_id, account_id, lot_id)
    REFERENCES receivables.advance_credit (tenant_id, property_id, account_id, id),
  CONSTRAINT credit_application_reverses_same_lot
    FOREIGN KEY (tenant_id, property_id, account_id, lot_id, reverses_id)
    REFERENCES receivables.credit_application (tenant_id, property_id, account_id, lot_id, id)
);
-- An application is reversed at most once.
CREATE UNIQUE INDEX credit_application_reversed_once ON receivables.credit_application (reverses_id)
  WHERE reverses_id IS NOT NULL;
CREATE INDEX credit_application_lot_idx ON receivables.credit_application (lot_id);

-- ---------- Append-only enforcement (BR-MNY-03): no role may change a ledger row, lot or application ----------
CREATE FUNCTION receivables.forbid_mutation() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'receivables.%: rows are append-only; post a reversal instead (BR-MNY-03)', TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END
$$;

CREATE TRIGGER ledger_entry_append_only BEFORE UPDATE OR DELETE ON receivables.ledger_entry
  FOR EACH ROW EXECUTE FUNCTION receivables.forbid_mutation();
CREATE TRIGGER advance_credit_immutable BEFORE UPDATE OR DELETE ON receivables.advance_credit
  FOR EACH ROW EXECUTE FUNCTION receivables.forbid_mutation();
CREATE TRIGGER credit_application_append_only BEFORE UPDATE OR DELETE ON receivables.credit_application
  FOR EACH ROW EXECUTE FUNCTION receivables.forbid_mutation();
-- m5: TRUNCATE skips row triggers and the DELETE revoke, so the statement itself is refused for every role.
CREATE TRIGGER ledger_entry_no_truncate BEFORE TRUNCATE ON receivables.ledger_entry
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();
CREATE TRIGGER advance_credit_no_truncate BEFORE TRUNCATE ON receivables.advance_credit
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();
CREATE TRIGGER credit_application_no_truncate BEFORE TRUNCATE ON receivables.credit_application
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();

-- ---------- Row-level security (ADR-0004) ----------
DO $$
DECLARE
  t text;
  property_scoped text[] := ARRAY[
    'billable_account', 'ledger_entry', 'number_series', 'advance_credit', 'credit_application'];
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

-- Financial rows are never deleted by the runtime role (BR-MNY-03, BR-ACC-04). The ledger, lots and applications
-- are insert-and-read only (the trigger above also refuses them for every role).
REVOKE DELETE ON receivables.billable_account, receivables.number_series FROM ps_app;
REVOKE UPDATE, DELETE ON receivables.ledger_entry, receivables.advance_credit, receivables.credit_application FROM ps_app;
REVOKE DELETE ON receivables.billable_account, receivables.number_series FROM ps_system;
-- Reporting has no access until the rpt_* views exist (I8): each table by name, see 0029.
REVOKE ALL ON receivables.billable_account, receivables.ledger_entry, receivables.number_series,
  receivables.advance_credit, receivables.credit_application
  FROM ps_readonly;
