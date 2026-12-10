-- 0095_receivables_booking_invoice: AMN-04 / OQ-11 / OQ-208 / OQ-229 / OQ-240 (I6 slice 4, ADR-0006 step 5).
-- 1. `invoice.source` gains `booking`: the invoice of a paid booking, posted at its confirmation from the booking's charge
--    snapshot. `booking_reference` names the booking (a cross-context UUID, no foreign key, CLAUDE.md section 5); a booking
--    invoice names one and no other invoice does. One non-cancelled invoice per booking (a redelivered confirmation is a no-op).
--    The reference is fixed once the invoice is numbered (the 0041 guard, extended).
-- 2. `booking_charge`: the charge snapshot of a paid booking as Bookings gave it with its online order or its credit
--    reservation (OQ-229: never repriced), and the settlement outcome Receivables records: `awaiting` until Bookings decides,
--    `invoiced`, `released`, or `not_postable` with a reason code (OQ-240: alerted, never retried). The snapshot's money,
--    rate, head, texts, entity and account never change after insert (a trigger, every role); the total is the sum of its parts.
--    The plan's Schema table (0095) lists only the invoice changes; the snapshot is needed because the confirmed event cannot
--    carry it (its slice 0 contract pins its keys; OQ-259 proposed).
-- Runs as ps_migrator. Touches only the `receivables` schema. Forward only, additive. RLS enabled and forced on the new table
-- with the tenant and restrictive property policies; ps_app never deletes; no access for ps_system or reporting.

-- ---------- 1. Booking invoices ----------
ALTER TABLE receivables.invoice DROP CONSTRAINT invoice_source_check;
ALTER TABLE receivables.invoice ADD CONSTRAINT invoice_source_check
  CHECK (source IN ('ad_hoc', 'recurring', 'opening', 'booking'));
ALTER TABLE receivables.invoice ADD COLUMN booking_reference uuid;
ALTER TABLE receivables.invoice ADD CONSTRAINT invoice_booking_reference_iff_booking
  CHECK ((source = 'booking') = (booking_reference IS NOT NULL));
-- AMN-04: one live invoice per booking (a cancelled one does not count).
CREATE UNIQUE INDEX invoice_booking_once ON receivables.invoice (tenant_id, property_id, booking_reference)
  WHERE booking_reference IS NOT NULL AND status <> 'cancelled';

CREATE OR REPLACE FUNCTION receivables.invoice_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  -- BIL-09: a cancelled invoice is terminal. Its PDF key (0038) and its cancellation date (set once) are the only columns that
  -- may change after cancellation; every other column, its reason and its date included, is fixed.
  IF OLD.status = 'cancelled' AND (
       (to_jsonb(NEW) - 'pdf_key' - 'cancelled_on') IS DISTINCT FROM (to_jsonb(OLD) - 'pdf_key' - 'cancelled_on')
    OR (OLD.cancelled_on IS NOT NULL AND NEW.cancelled_on IS DISTINCT FROM OLD.cancelled_on)
  ) THEN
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
    -- 0095 (I6 slice 4, AMN-04): the booking a booking invoice is for.
    OR NEW.booking_reference IS DISTINCT FROM OLD.booking_reference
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
    OR NEW.unit_label IS DISTINCT FROM OLD.unit_label
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  ) THEN
    RAISE EXCEPTION 'receivables.invoice: a posted invoice is immutable; only settlement and cancellation change (BR-MNY-03)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

-- ---------- 2. The booking charge snapshot and its settlement ----------
CREATE TABLE receivables.booking_charge (
  id                    uuid        PRIMARY KEY,
  tenant_id             uuid        NOT NULL,
  property_id           uuid        NOT NULL,
  booking_id            uuid        NOT NULL,
  account_id            uuid        NOT NULL,
  collecting_entity_id  uuid        NOT NULL,
  charge_head_id        uuid,
  tax_rate_bp           integer     NOT NULL CHECK (tax_rate_bp BETWEEN 0 AND 10000),
  hsn_sac               text        CHECK (hsn_sac IS NULL OR hsn_sac ~ '^[0-9]{2,8}$'),
  line_description      text        CHECK (line_description IS NULL OR char_length(line_description) BETWEEN 1 AND 200),
  round_off_enabled     boolean     NOT NULL,
  fee_minor             bigint      NOT NULL CHECK (fee_minor >= 0),
  tax_minor             bigint      NOT NULL CHECK (tax_minor >= 0),
  deposit_minor         bigint      NOT NULL CHECK (deposit_minor >= 0),
  round_off_minor       bigint      NOT NULL CHECK (round_off_minor BETWEEN -49 AND 50),
  total_minor           bigint      NOT NULL CHECK (total_minor >= 1),
  settlement            text        NOT NULL DEFAULT 'awaiting'
                                    CHECK (settlement IN ('awaiting', 'invoiced', 'released', 'not_postable')),
  settlement_reason     text        CHECK (settlement_reason IS NULL OR settlement_reason ~ '^[a-z_]{1,60}$'),
  invoice_id            uuid,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_by            uuid,
  deleted_at            timestamptz CHECK (deleted_at IS NULL),
  version               integer     NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, property_id, booking_id),
  CONSTRAINT booking_charge_total_is_sum CHECK (total_minor = fee_minor + tax_minor + deposit_minor + round_off_minor),
  CONSTRAINT booking_charge_fee_head CHECK (fee_minor = 0 OR (charge_head_id IS NOT NULL AND line_description IS NOT NULL)),
  CONSTRAINT booking_charge_invoiced_names_invoice CHECK ((settlement = 'invoiced') = (invoice_id IS NOT NULL))
);

-- BR-MNY-03 / OQ-229: the snapshot is fixed when written; only the settlement columns move.
CREATE FUNCTION receivables.booking_charge_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'settlement' - 'settlement_reason' - 'invoice_id' - 'updated_at' - 'updated_by' - 'version')
     IS DISTINCT FROM
     (to_jsonb(OLD) - 'settlement' - 'settlement_reason' - 'invoice_id' - 'updated_at' - 'updated_by' - 'version') THEN
    RAISE EXCEPTION 'receivables.booking_charge: the charge snapshot of a booking is fixed when written (OQ-229)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER booking_charge_guard BEFORE UPDATE ON receivables.booking_charge
  FOR EACH ROW EXECUTE FUNCTION receivables.booking_charge_guard();

ALTER TABLE receivables.booking_charge ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.booking_charge FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON receivables.booking_charge
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.booking_charge AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

REVOKE DELETE, TRUNCATE ON receivables.booking_charge FROM ps_app;
REVOKE ALL ON receivables.booking_charge FROM ps_system;
REVOKE ALL ON receivables.booking_charge FROM ps_readonly;
