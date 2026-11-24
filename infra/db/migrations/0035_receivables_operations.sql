-- 0035_receivables_operations: the reconciliation findings of the nightly job (R-01, I4 slice 6). Runs as ps_migrator.
-- Touches only the receivables schema. The table is property-scoped: RLS is enabled and forced with a tenant policy and a
-- restrictive property policy (ADR-0004). A finding is append-only (CLAUDE.md section 6, BR-MNY-03): the runtime role may
-- insert and read it and nothing else. A check never corrects a value; it records what it found and the alert follows.
-- The statement_export of the I4 schema table is not in this migration (Slice 7 adds it in its own migration).
-- ps_system gets nothing: the reconciliation is a tenant job that opens its transaction with the job's RLS context.

-- ---------- Reconciliation finding (R-01) ----------
-- One row per property, check date (property-local, BR-MNY-06), kind and subject. The unique key makes a repeated check of
-- the same day write nothing twice. `expected` and `actual` hold digit strings or a stable word, never a name or a number
-- of a document (ADR-0008: a finding names the series or account by id).
CREATE TABLE receivables.reconciliation_finding (
  id              uuid        PRIMARY KEY,
  tenant_id       uuid        NOT NULL,
  property_id     uuid        NOT NULL,
  check_date      date        NOT NULL,
  kind            text        NOT NULL CHECK (kind IN (
                    'balance_mismatch', 'advance_mismatch', 'amount_paid_mismatch',
                    'series_gap', 'series_duplicate', 'series_next_number',
                    'run_count_mismatch', 'run_total_mismatch')),
  subject_kind    text        NOT NULL CHECK (subject_kind IN ('billable_account', 'invoice', 'number_series', 'invoice_run')),
  subject_id      uuid        NOT NULL,
  expected        text        NOT NULL CHECK (char_length(expected) BETWEEN 1 AND 40),
  actual          text        NOT NULL CHECK (char_length(actual) BETWEEN 1 AND 40),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz CHECK (deleted_at IS NULL),
  version         integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  UNIQUE (tenant_id, property_id, check_date, kind, subject_kind, subject_id, expected, actual),
  UNIQUE (tenant_id, property_id, id)
);
CREATE INDEX reconciliation_finding_by_property ON receivables.reconciliation_finding (tenant_id, property_id, check_date);

-- ---------- Row-level security (ADR-0004) ----------
ALTER TABLE receivables.reconciliation_finding ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.reconciliation_finding FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON receivables.reconciliation_finding
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.reconciliation_finding AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- ---------- Grants ----------
-- Append-only for the runtime role: no UPDATE and no DELETE. The system and read-only roles get nothing (migration 0001
-- defaults are revoked explicitly).
REVOKE UPDATE, DELETE ON receivables.reconciliation_finding FROM ps_app;
REVOKE ALL ON receivables.reconciliation_finding FROM ps_system;
REVOKE ALL ON receivables.reconciliation_finding FROM ps_readonly;

-- The append-only rule also holds for a row the runtime role could reach through a later grant: a trigger refuses it.
CREATE FUNCTION receivables.reconciliation_finding_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'reconciliation findings are append-only (R-01)' USING ERRCODE = 'insufficient_privilege';
END
$$;
CREATE TRIGGER reconciliation_finding_no_change BEFORE UPDATE OR DELETE ON receivables.reconciliation_finding
  FOR EACH ROW EXECUTE FUNCTION receivables.reconciliation_finding_append_only();
-- m5: TRUNCATE is refused for every role: the statement trigger refuses it even for the owner, and the grant is revoked from the
-- runtime role. A finding is never removed in bulk (BR-MNY-03).
CREATE TRIGGER reconciliation_finding_no_truncate BEFORE TRUNCATE ON receivables.reconciliation_finding
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.reconciliation_finding_append_only();
REVOKE TRUNCATE ON receivables.reconciliation_finding FROM ps_app;

-- ---------- Series start (M1, BR-MNY-05, R-01) ----------
-- The configured start of a number series: the next number it is configured with before its first use (ADM-04), or 1 when it
-- is opened. Backfilled from next_number while a series is unused, else 1. The reconciliation counts gaps from it, so a
-- series that starts at 50 is not a gap of 1 to 49 (I4 slice 6). The append-only guard of number_series is unchanged.
ALTER TABLE receivables.number_series ADD COLUMN start_number integer NOT NULL DEFAULT 1
  CHECK (start_number BETWEEN 1 AND 1000000);
UPDATE receivables.number_series SET start_number = CASE WHEN first_used_at IS NULL THEN next_number ELSE 1 END;
