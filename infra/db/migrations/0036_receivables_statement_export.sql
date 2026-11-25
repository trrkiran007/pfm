-- 0036_receivables_statement_export: the statement exports of an account (BIL-13, I4 slice 7). Runs as ps_migrator.
-- Touches only the receivables schema. Property-scoped: RLS is enabled and forced with a tenant policy and a restrictive
-- property policy (ADR-0004). A request writes this row and statement.requested.v1 in one transaction; the worker renders the
-- PDF and records its key here. An export is never deleted (BR-MNY-03: it is a record of what was handed out).

-- ---------- Statement export (BIL-13) ----------
-- The period is property-local dates (BR-MNY-06) and is bounded by the domain (366 days, inclusive). `pdf_key` is a storage
-- key of UUIDs only (ADR-0008): receivables/{tenant}/{property}/statements/{id}.pdf. It is set exactly when the export is
-- rendered, and a rendered export never changes again.
CREATE TABLE receivables.statement_export (
  id              uuid        PRIMARY KEY,
  tenant_id       uuid        NOT NULL,
  property_id     uuid        NOT NULL,
  account_id      uuid        NOT NULL,
  period_from     date        NOT NULL,
  period_to       date        NOT NULL,
  state           text        NOT NULL CHECK (state IN ('requested', 'rendered')),
  pdf_key         text        CHECK (pdf_key IS NULL OR pdf_key ~ '^receivables/[0-9a-f-]{36}/[0-9a-f-]{36}/statements/[0-9a-f-]{36}\.pdf$'),
  rendered_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz CHECK (deleted_at IS NULL),
  version         integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  CHECK (period_from <= period_to),
  CHECK ((state = 'rendered') = (pdf_key IS NOT NULL AND rendered_at IS NOT NULL)),
  CHECK (pdf_key IS NULL OR state = 'rendered'),
  UNIQUE (tenant_id, property_id, id),
  CONSTRAINT statement_export_account_same_property
    FOREIGN KEY (tenant_id, property_id, account_id) REFERENCES receivables.billable_account (tenant_id, property_id, id)
);
CREATE INDEX statement_export_by_account ON receivables.statement_export (tenant_id, property_id, account_id, created_at);

-- ---------- Row-level security (ADR-0004) ----------
ALTER TABLE receivables.statement_export ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.statement_export FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON receivables.statement_export
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.statement_export AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- ---------- Grants ----------
-- The runtime role reads, inserts and marks an export rendered. No delete, and the system and read-only roles get nothing.
REVOKE ALL ON receivables.statement_export FROM ps_app;
GRANT SELECT, INSERT, UPDATE ON receivables.statement_export TO ps_app;
REVOKE ALL ON receivables.statement_export FROM ps_system;
REVOKE ALL ON receivables.statement_export FROM ps_readonly;

-- A row is never removed, by any role, and a rendered export never changes (BR-MNY-03).
CREATE FUNCTION receivables.statement_export_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'receivables.statement_export: exports are never deleted (BR-MNY-03)' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state = 'rendered' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'receivables.statement_export: a rendered export is immutable (BR-MNY-03)' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.property_id IS DISTINCT FROM OLD.property_id
     OR NEW.account_id IS DISTINCT FROM OLD.account_id OR NEW.period_from IS DISTINCT FROM OLD.period_from
     OR NEW.period_to IS DISTINCT FROM OLD.period_to THEN
    RAISE EXCEPTION 'receivables.statement_export: the account and period are fixed at request' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER statement_export_guard BEFORE UPDATE ON receivables.statement_export
  FOR EACH ROW EXECUTE FUNCTION receivables.statement_export_guard();
CREATE TRIGGER statement_export_no_delete BEFORE DELETE ON receivables.statement_export
  FOR EACH ROW EXECUTE FUNCTION receivables.statement_export_guard();
CREATE TRIGGER statement_export_no_truncate BEFORE TRUNCATE ON receivables.statement_export
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();
