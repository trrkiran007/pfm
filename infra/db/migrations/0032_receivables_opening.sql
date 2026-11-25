-- 0032_receivables_opening: the opening-balance import record (BIL-11, OQ-02, OQ-74) and the opening due date rule.
-- Runs as ps_migrator. Touches only the receivables schema. The import writes its opening invoices and advance lots
-- through the posting engine in the same transaction; this table records what was asked and what was loaded.
-- No personal data in clear: a row result carries its row number, field, stable code and the ids of what it loaded.

-- ---------- Opening import record (BIL-11): a dry run and a commit both leave one row ----------
CREATE TABLE receivables.opening_import (
  id                  uuid        PRIMARY KEY,
  tenant_id           uuid        NOT NULL,
  property_id         uuid        NOT NULL,
  mode                text        NOT NULL CHECK (mode IN ('dry_run', 'commit')),
  -- Keyed fingerprint of the file (HMAC under the receivables key), never the file itself.
  file_hash           text        NOT NULL CHECK (file_hash ~ '^[0-9a-f]{64}$'),
  -- The property-local day of the import (BR-MNY-06): the posting day of the opening invoices and advances.
  business_date       date        NOT NULL,
  row_count           integer     NOT NULL CHECK (row_count >= 0),
  loaded_count        integer     NOT NULL CHECK (loaded_count >= 0),
  rejected_count      integer     NOT NULL CHECK (rejected_count >= 0),
  loaded_total_minor  bigint      NOT NULL CHECK (loaded_total_minor >= 0),
  -- One entry per data row: row number, status, and for a rejected row its field and stable code (no names, no free text).
  results             jsonb       NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(results) = 'array'),
  CONSTRAINT opening_import_counts CHECK (loaded_count + rejected_count = row_count),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  created_by          uuid,
  updated_by          uuid,
  deleted_at          timestamptz CHECK (deleted_at IS NULL),
  version             integer     NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, property_id, id)
);

-- An import record is written once and never changed or deleted (BR-MNY-03).
CREATE TRIGGER opening_import_append_only BEFORE UPDATE OR DELETE ON receivables.opening_import
  FOR EACH ROW EXECUTE FUNCTION receivables.forbid_mutation();
CREATE TRIGGER opening_import_no_truncate BEFORE TRUNCATE ON receivables.opening_import
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();

-- ---------- Row-level security (ADR-0004) ----------
ALTER TABLE receivables.opening_import ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.opening_import FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON receivables.opening_import
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.opening_import AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- ---------- Grants: no role deletes an import record; reporting has no access until I8 ----------
REVOKE DELETE, UPDATE ON receivables.opening_import FROM ps_app;
REVOKE ALL ON receivables.opening_import FROM ps_system;
-- A default privilege does not reach a table that already exists, so the reporting role is revoked by name (see 0029).
REVOKE ALL ON receivables.opening_import FROM ps_readonly;

-- ---------- Opening invoices may be due before they are issued (OQ-02) ----------
-- An opening due keeps its original due date, which can be before the day the balance is imported on. Every other
-- invoice still has a due date on or after its issue date.
ALTER TABLE receivables.invoice DROP CONSTRAINT invoice_dates;
ALTER TABLE receivables.invoice ADD CONSTRAINT invoice_dates CHECK (
  status = 'draft'
  OR (issue_date IS NOT NULL AND due_date IS NOT NULL AND (due_date >= issue_date OR source = 'opening')));

-- ---------- Reversal of an opening advance lot (OQ-74, OQ-62): append-only, at most one per lot ----------
-- The lot itself is immutable (0030). Reversing an unused opening lot writes one row here and one ledger entry that moves
-- the advance balance back down (an ADR-0015 credit_reversed entry, ref = the reversal); the lot's remainder is then zero and it no longer counts for posting or for the account's
-- opening set. The reason is free text: kept here as typed, never in an audit row or an idempotency response in clear (D3).
CREATE TABLE receivables.advance_credit_reversal (
  id              uuid        PRIMARY KEY,
  tenant_id       uuid        NOT NULL,
  property_id     uuid        NOT NULL,
  account_id      uuid        NOT NULL,
  lot_id          uuid        NOT NULL,
  amount_minor    bigint      NOT NULL CHECK (amount_minor > 0),
  reason          text        NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 300),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz CHECK (deleted_at IS NULL),
  version         integer     NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, property_id, id),
  CONSTRAINT advance_credit_reversal_once UNIQUE (lot_id),
  CONSTRAINT advance_credit_reversal_lot_same_account
    FOREIGN KEY (tenant_id, property_id, account_id, lot_id)
    REFERENCES receivables.advance_credit (tenant_id, property_id, account_id, id)
);

CREATE TRIGGER advance_credit_reversal_append_only BEFORE UPDATE OR DELETE ON receivables.advance_credit_reversal
  FOR EACH ROW EXECUTE FUNCTION receivables.forbid_mutation();
CREATE TRIGGER advance_credit_reversal_no_truncate BEFORE TRUNCATE ON receivables.advance_credit_reversal
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();

ALTER TABLE receivables.advance_credit_reversal ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.advance_credit_reversal FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON receivables.advance_credit_reversal
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.advance_credit_reversal AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

REVOKE UPDATE, DELETE ON receivables.advance_credit_reversal FROM ps_app;
REVOKE ALL ON receivables.advance_credit_reversal FROM ps_system;
-- A default privilege does not reach a table that already exists, so the reporting role is revoked by name (see 0029).
REVOKE ALL ON receivables.advance_credit_reversal FROM ps_readonly;

-- ---------- An opening invoice carries no tax and no round-off (OQ-02, ADR-0015 B): the database refuses otherwise ----------
ALTER TABLE receivables.invoice ADD CONSTRAINT invoice_opening_untaxed CHECK (
  source <> 'opening' OR (tax_minor = 0 AND round_off_minor = 0));
