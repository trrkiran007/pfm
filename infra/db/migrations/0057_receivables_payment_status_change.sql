-- 0057_receivables_payment_status_change: the state history of a cheque (PAY-05, BR-PAY-05, RCT-06, OQ-103; ADR-0011 ruling 3;
-- I5 slice 3). Runs as ps_migrator. Touches only the receivables schema.
-- One row per step, append-only for every role: received (at record or confirmation), deposited, cleared, bounced, rejected. A
-- bounce keeps its reason (free text, staff only, never in the audit log) and what happened to the bounce charge (OQ-103).

CREATE TABLE receivables.payment_status_change (
  id                        uuid        PRIMARY KEY,
  tenant_id                 uuid        NOT NULL,
  property_id               uuid        NOT NULL,
  account_id                uuid        NOT NULL,
  payment_id                uuid        NOT NULL,
  from_state                text        CHECK (from_state IS NULL OR from_state IN (
                              'pending_confirmation', 'received', 'deposited', 'cleared', 'bounced', 'rejected', 'reversed')),
  to_state                  text        NOT NULL CHECK (to_state IN (
                              'pending_confirmation', 'received', 'deposited', 'cleared', 'bounced', 'rejected', 'reversed')),
  -- BR-MNY-06: the property-local day of the step (received: the payment date; the others as staff recorded them).
  status_date               date        NOT NULL,
  reason                    text        CHECK (reason IS NULL OR char_length(reason) BETWEEN 1 AND 500),
  bounce_charge_outcome     text        CHECK (bounce_charge_outcome IS NULL OR bounce_charge_outcome IN (
                              'none', 'charged', 'charge_head_inactive', 'unit_not_billable')),
  bounce_charge_invoice_id  uuid,
  created_at                timestamptz NOT NULL DEFAULT now(),
  -- Common columns (BRD section 8). The row is append-only, so these keep their first values.
  updated_at                timestamptz NOT NULL DEFAULT now(),
  created_by                uuid,
  updated_by                uuid,
  deleted_at                timestamptz CHECK (deleted_at IS NULL),
  version                   integer     NOT NULL DEFAULT 1,
  -- PAY-05: only a bounce carries a reason and a bounce-charge outcome; a charge names its invoice exactly when charged.
  CONSTRAINT payment_status_change_bounce_shape CHECK (
    (to_state = 'bounced') = (reason IS NOT NULL)
    AND (to_state = 'bounced') = (bounce_charge_outcome IS NOT NULL)
    AND (bounce_charge_invoice_id IS NOT NULL) = (bounce_charge_outcome IS NOT DISTINCT FROM 'charged')),
  UNIQUE (tenant_id, property_id, id),
  CONSTRAINT payment_status_change_payment_same_account
    FOREIGN KEY (tenant_id, property_id, account_id, payment_id)
    REFERENCES receivables.payment (tenant_id, property_id, account_id, id),
  -- OQ-103: the bounce charge is an invoice of the cheque's own account.
  CONSTRAINT payment_status_change_charge_same_account
    FOREIGN KEY (tenant_id, property_id, account_id, bounce_charge_invoice_id)
    REFERENCES receivables.invoice (tenant_id, property_id, account_id, id)
);
CREATE INDEX payment_status_change_payment_idx ON receivables.payment_status_change (payment_id, created_at);
-- A payment reaches each state at most once (the machine has no cycle).
CREATE UNIQUE INDEX payment_status_change_once ON receivables.payment_status_change (payment_id, to_state);

CREATE TRIGGER payment_status_change_append_only BEFORE UPDATE OR DELETE ON receivables.payment_status_change
  FOR EACH ROW EXECUTE FUNCTION receivables.forbid_mutation();
CREATE TRIGGER payment_status_change_no_truncate BEFORE TRUNCATE ON receivables.payment_status_change
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();

-- ---------- Row-level security (ADR-0004) ----------
ALTER TABLE receivables.payment_status_change ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.payment_status_change FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON receivables.payment_status_change
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.payment_status_change AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- ---------- Grants ----------
-- The runtime role inserts and reads only; the system and reporting roles get nothing until the reporting views exist (I8).
REVOKE UPDATE, DELETE ON receivables.payment_status_change FROM ps_app;
REVOKE ALL ON receivables.payment_status_change FROM ps_system;
REVOKE ALL ON receivables.payment_status_change FROM ps_readonly;
