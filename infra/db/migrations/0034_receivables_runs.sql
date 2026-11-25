-- 0034_receivables_runs: invoice runs (BIL-05 preview and batched post, BIL-08 bulk ad-hoc), their items, the run link on
-- an invoice, and the charge head snapshot of a recurring invoice line (I4 slice 5). Runs as ps_migrator. Touches only the
-- receivables schema. Both new tables are property-scoped: RLS is enabled and forced with a tenant policy and a restrictive
-- property policy (ADR-0004). Nothing is ever deleted (BR-ACC-04); a decided item and a posted run keep their content.
-- ps_system gets nothing: the run poster is a tenant job that opens its transaction with the job's RLS context (CLAUDE.md
-- section 9), so the worker needs no cross-tenant read of these tables.

-- ---------- Invoice run (BIL-05, BR-BIL-01, OQ-66) ----------
-- kind recurring (a fee plan run for one property and period, OQ-03) or ad_hoc (BIL-08, no period). The issue and due dates
-- are fixed when posting starts and never change; a resume keeps them. The snapshot hash covers the content of every item
-- (plan version and head values, never line ids), so a changed input before posting is PREVIEW_STALE (OQ-66).
CREATE TABLE receivables.invoice_run (
  id              uuid        PRIMARY KEY,
  tenant_id       uuid        NOT NULL,
  property_id     uuid        NOT NULL,
  kind            text        NOT NULL CHECK (kind IN ('recurring', 'ad_hoc')),
  state           text        NOT NULL CHECK (state IN ('previewed', 'awaiting_approval', 'posting', 'posted', 'failed', 'discarded')),
  period_start    date,
  period_end      date,
  cycle           text        CHECK (cycle IN ('monthly', 'quarterly', 'half_yearly', 'yearly')),
  issue_date      date,
  due_date        date,
  batch_size      integer     NOT NULL CHECK (batch_size BETWEEN 1 AND 1000),
  snapshot_hash   text        NOT NULL CHECK (char_length(snapshot_hash) = 64),
  item_count      integer     NOT NULL DEFAULT 0 CHECK (item_count >= 0),
  ready_count     integer     NOT NULL DEFAULT 0 CHECK (ready_count >= 0),
  posted_count    integer     NOT NULL DEFAULT 0 CHECK (posted_count >= 0),
  skipped_count   integer     NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),
  exception_count integer     NOT NULL DEFAULT 0 CHECK (exception_count >= 0),
  -- A1 (M1): total_minor is the previewed total of the ready items and never changes after the preview. posted_total_minor
  -- is the sum of the posted invoices, recomputed from the items in the same transaction as each batch and as the finish.
  total_minor     bigint      NOT NULL DEFAULT 0 CHECK (total_minor >= 0 AND total_minor <= 9007199254740991),
  posted_total_minor bigint   NOT NULL DEFAULT 0 CHECK (posted_total_minor >= 0 AND posted_total_minor <= 9007199254740991),
  failure_code    text,
  -- BIL-08: the lines of a bulk ad-hoc run (charge head, amount, description). Empty for a recurring run. The poster
  -- recomputes the snapshot from them on the posting day (OQ-66), so they are fixed with the run.
  ad_hoc_lines    jsonb       NOT NULL DEFAULT '[]'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  version         integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  UNIQUE (tenant_id, property_id, id),
  CONSTRAINT invoice_run_shape CHECK (
    (kind = 'recurring' AND period_start IS NOT NULL AND period_end IS NOT NULL AND cycle IS NOT NULL
       AND period_end >= period_start)
    OR (kind = 'ad_hoc' AND period_start IS NULL AND period_end IS NULL AND cycle IS NULL)),
  -- The issue and due dates exist from posting on, and only then (OQ-66).
  CONSTRAINT invoice_run_dates_from_post CHECK (
    (issue_date IS NULL AND due_date IS NULL) OR state IN ('posting', 'posted', 'failed')),
  CONSTRAINT invoice_run_issued_when_posting CHECK (
    state NOT IN ('posting', 'posted', 'failed') OR issue_date IS NOT NULL)
);
-- BR-BIL-01 / OQ-03 / A8 (M11): at most one unfinished recurring run per property and period. A posted or discarded run
-- does not block a new run of its period: the new run skips the accounts already invoiced and bills the cancelled ones.
CREATE UNIQUE INDEX invoice_run_one_live_recurring ON receivables.invoice_run (tenant_id, property_id, period_start)
  WHERE kind = 'recurring' AND state IN ('previewed', 'awaiting_approval', 'posting', 'failed');
CREATE INDEX invoice_run_by_state ON receivables.invoice_run (tenant_id, property_id, state, created_at);

CREATE FUNCTION receivables.invoice_run_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'invoice runs are never deleted (BR-ACC-04)' USING ERRCODE = '23514';
  END IF;
  IF NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.period_start IS DISTINCT FROM OLD.period_start
     OR NEW.period_end IS DISTINCT FROM OLD.period_end
     OR NEW.cycle IS DISTINCT FROM OLD.cycle
     OR NEW.snapshot_hash IS DISTINCT FROM OLD.snapshot_hash
     OR NEW.batch_size IS DISTINCT FROM OLD.batch_size
     OR NEW.total_minor IS DISTINCT FROM OLD.total_minor
     OR NEW.ad_hoc_lines IS DISTINCT FROM OLD.ad_hoc_lines
     OR (OLD.issue_date IS NOT NULL AND NEW.issue_date IS DISTINCT FROM OLD.issue_date)
     OR (OLD.due_date IS NOT NULL AND NEW.due_date IS DISTINCT FROM OLD.due_date) THEN
    RAISE EXCEPTION 'invoice run is fixed: its kind, period, snapshot, issue date and due date cannot change (OQ-66)'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER invoice_run_guard BEFORE UPDATE OR DELETE ON receivables.invoice_run
  FOR EACH ROW EXECUTE FUNCTION receivables.invoice_run_guard();
CREATE FUNCTION receivables.invoice_run_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'invoice runs are never truncated (BR-ACC-04)' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER invoice_run_no_truncate BEFORE TRUNCATE ON receivables.invoice_run
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.invoice_run_no_truncate();

-- ---------- Invoice run item (BIL-05) ----------
-- One item per account subject: a unit or a member. The account is set once, when the batch posts (the account row is
-- created then, BR-ACC-02 aside, under the posting lock order). The stored snapshot is non-personal JSON (the lines, the
-- head values, the totals and the plan version); no name is stored here. A ready item is decided once (posted or skipped); its content
-- never changes. An exception is terminal and never posts.
CREATE TABLE receivables.invoice_run_item (
  id                uuid        PRIMARY KEY,
  tenant_id         uuid        NOT NULL,
  property_id       uuid        NOT NULL,
  run_id            uuid        NOT NULL,
  position          integer     NOT NULL CHECK (position >= 1),
  subject_kind      text        NOT NULL CHECK (subject_kind IN ('unit', 'member')),
  subject_id        uuid        NOT NULL,
  account_id        uuid,
  state             text        NOT NULL CHECK (state IN ('ready', 'posted', 'skipped', 'exception')),
  code              text,
  warnings          text[]      NOT NULL DEFAULT '{}',
  fee_plan_id       uuid,
  fee_plan_version  integer     CHECK (fee_plan_version IS NULL OR fee_plan_version >= 1),
  snapshot          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  item_hash         text        NOT NULL CHECK (char_length(item_hash) = 64),
  total_minor       bigint      NOT NULL DEFAULT 0 CHECK (total_minor >= 0 AND total_minor <= 9007199254740991),
  invoice_id        uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  version           integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  UNIQUE (tenant_id, property_id, id),
  CONSTRAINT invoice_run_item_run_same_property
    FOREIGN KEY (tenant_id, property_id, run_id) REFERENCES receivables.invoice_run (tenant_id, property_id, id),
  CONSTRAINT invoice_run_item_account_same_property
    FOREIGN KEY (tenant_id, property_id, account_id) REFERENCES receivables.billable_account (tenant_id, property_id, id),
  CONSTRAINT invoice_run_item_plan_same_property
    FOREIGN KEY (tenant_id, property_id, fee_plan_id) REFERENCES receivables.fee_plan (tenant_id, property_id, id),
  CONSTRAINT invoice_run_item_invoice_same_property
    FOREIGN KEY (tenant_id, property_id, invoice_id) REFERENCES receivables.invoice (tenant_id, property_id, id),
  CONSTRAINT invoice_run_item_posted_has_invoice CHECK (state <> 'posted' OR invoice_id IS NOT NULL),
  CONSTRAINT invoice_run_item_exception_has_code CHECK (state <> 'exception' OR code IS NOT NULL),
  -- C9: a code is one of the documented stable codes (the domain's RUN_EXCEPTION_CODES, RUN_SKIP_CODES and the poster's
  -- per-item refusals, A3). The list is mirrored in packages/domain/receivables/src/invoice-run.ts and tested against it.
  CONSTRAINT invoice_run_item_code_known CHECK (code IS NULL OR code IN (
    'NO_FEE_PLAN', 'PLAN_CYCLE_MISMATCH', 'NO_APPLICABLE_LINE', 'LINE_NEEDS_UNIT', 'NO_AREA',
    'UNIT_OF_MEASURE_MISMATCH', 'CHARGE_HEAD_MISSING', 'LEDGER_CODE_MISSING', 'ZERO_TOTAL', 'AMOUNT_OUT_OF_RANGE',
    'TAX_REGISTRATION_REQUIRED', 'UNIT_NOT_FOUND', 'UNIT_BLOCKED', 'UNIT_NOT_BILLABLE',
    'ALREADY_INVOICED', 'VACANT_SKIPPED', 'MEMBER_IS_OCCUPANT', 'PARKING_FLAG_OFF', 'PARKING_NOT_CONFIGURED'))
);
CREATE UNIQUE INDEX invoice_run_item_position ON receivables.invoice_run_item (run_id, position);
CREATE UNIQUE INDEX invoice_run_item_subject ON receivables.invoice_run_item (run_id, subject_kind, subject_id);
CREATE INDEX invoice_run_item_by_state ON receivables.invoice_run_item (run_id, state, position);

CREATE FUNCTION receivables.invoice_run_item_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'invoice run items are never deleted (BR-ACC-04)' USING ERRCODE = '23514';
  END IF;
  IF NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.position IS DISTINCT FROM OLD.position
     OR NEW.subject_kind IS DISTINCT FROM OLD.subject_kind
     OR NEW.subject_id IS DISTINCT FROM OLD.subject_id
     OR (OLD.account_id IS NOT NULL AND NEW.account_id IS DISTINCT FROM OLD.account_id)
     OR NEW.fee_plan_id IS DISTINCT FROM OLD.fee_plan_id
     OR NEW.fee_plan_version IS DISTINCT FROM OLD.fee_plan_version
     OR NEW.snapshot IS DISTINCT FROM OLD.snapshot
     OR NEW.item_hash IS DISTINCT FROM OLD.item_hash
     OR NEW.total_minor IS DISTINCT FROM OLD.total_minor
     OR NEW.warnings IS DISTINCT FROM OLD.warnings THEN
    RAISE EXCEPTION 'invoice run item content is fixed once the run is previewed (OQ-66)' USING ERRCODE = '23514';
  END IF;
  -- A decision is taken once (BIL-05, C8). A ready item moves to posted or skipped (the batch poster) or to exception (the
  -- poster's per-item refusal, A3; its code must be a documented code, see invoice_run_item_code_known). A decided item,
  -- posted, skipped or exception, is fixed in every column except its audit columns (updated_at, updated_by, version): the
  -- state, account, invoice, code, warnings, plan, snapshot, hash and totals all compare equal to the stored row.
  IF OLD.state <> 'ready'
     AND (to_jsonb(NEW) - 'updated_at' - 'updated_by' - 'version') IS DISTINCT FROM (to_jsonb(OLD) - 'updated_at' - 'updated_by' - 'version') THEN
    RAISE EXCEPTION 'a decided invoice run item is fixed (BIL-05)' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER invoice_run_item_guard BEFORE UPDATE OR DELETE ON receivables.invoice_run_item
  FOR EACH ROW EXECUTE FUNCTION receivables.invoice_run_item_guard();
CREATE FUNCTION receivables.invoice_run_item_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'invoice run items are never truncated (BR-ACC-04)' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER invoice_run_item_no_truncate BEFORE TRUNCATE ON receivables.invoice_run_item
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.invoice_run_item_no_truncate();

-- ---------- Invoice: the run link (BIL-05) ----------
ALTER TABLE receivables.invoice ADD COLUMN run_id uuid;
ALTER TABLE receivables.invoice ADD CONSTRAINT invoice_run_same_property
  FOREIGN KEY (tenant_id, property_id, run_id) REFERENCES receivables.invoice_run (tenant_id, property_id, id);
CREATE INDEX invoice_by_run ON receivables.invoice (tenant_id, property_id, run_id) WHERE run_id IS NOT NULL;

-- ---------- Invoice line: the charge head snapshot (BIL-01, M5 of slice 4) ----------
-- Additive and nullable for the lines of earlier slices. A charge line of a recurring invoice must carry the head it was
-- priced from, its allocation priority and its ledger code (the trigger below; a CHECK cannot see the parent invoice).
ALTER TABLE receivables.invoice_line ADD COLUMN charge_head_id uuid;
ALTER TABLE receivables.invoice_line ADD COLUMN allocation_priority integer
  CHECK (allocation_priority IS NULL OR allocation_priority BETWEEN 1 AND 1000);
ALTER TABLE receivables.invoice_line ADD COLUMN ledger_code text
  CHECK (ledger_code IS NULL OR ledger_code ~ '^[A-Za-z0-9_.-]{1,32}$');
ALTER TABLE receivables.invoice_line ADD CONSTRAINT invoice_line_charge_head_same_property
  FOREIGN KEY (tenant_id, property_id, charge_head_id) REFERENCES receivables.charge_head (tenant_id, property_id, id);

CREATE FUNCTION receivables.invoice_line_recurring_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_source text;
BEGIN
  SELECT source INTO parent_source FROM receivables.invoice WHERE id = NEW.invoice_id;
  -- m11: a line whose invoice the lookup does not find is refused (fails closed), never admitted as a non-recurring line.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'an invoice line belongs to an invoice of this property (m11)' USING ERRCODE = '23514';
  END IF;
  IF parent_source = 'recurring' AND NEW.kind = 'charge'
     AND (NEW.charge_head_id IS NULL OR NEW.allocation_priority IS NULL OR NEW.ledger_code IS NULL) THEN
    RAISE EXCEPTION 'a recurring invoice line carries its charge head snapshot (charge head, priority, ledger code)'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER invoice_line_recurring_snapshot BEFORE INSERT ON receivables.invoice_line
  FOR EACH ROW EXECUTE FUNCTION receivables.invoice_line_recurring_snapshot();

-- ---------- Row-level security (ADR-0004) ----------
ALTER TABLE receivables.invoice_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.invoice_run FORCE ROW LEVEL SECURITY;
ALTER TABLE receivables.invoice_run_item ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.invoice_run_item FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON receivables.invoice_run
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY tenant_isolation ON receivables.invoice_run_item
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());

CREATE POLICY property_scope ON receivables.invoice_run AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());
CREATE POLICY property_scope ON receivables.invoice_run_item AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- ---------- Grants ----------
-- The default privileges of migration 0001 grant DELETE to ps_app and ps_system and SELECT to ps_readonly: each table is
-- revoked explicitly (no DELETE for the runtime role, nothing for the system or read-only roles).
REVOKE DELETE ON receivables.invoice_run, receivables.invoice_run_item FROM ps_app;
REVOKE ALL ON receivables.invoice_run, receivables.invoice_run_item FROM ps_system;
REVOKE ALL ON receivables.invoice_run, receivables.invoice_run_item FROM ps_readonly;
