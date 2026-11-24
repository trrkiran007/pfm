-- 0041_receivables_invoice_cancelled_on: the property-local date of an invoice's cancellation (BIL-07, OQ-93; I4 slice 7 fix 2,
-- O1). Runs as ps_migrator. Touches only the receivables schema. The cancelled PDF shows this date, so it is stored once, at the
-- cancellation, from the same business date the cancellation's ledger entry carries (the property timezone, BR-MNY-06).
-- The cancelled-row guard of 0037 refuses any change to a cancelled invoice; it now admits two things only: the PDF key (0038
-- governs it) and the cancellation date, once, when it is first set. Every other substance column stays frozen.

ALTER TABLE receivables.invoice ADD COLUMN cancelled_on date;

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

-- Backfill: an invoice cancelled before this migration takes its date from its cancellation ledger entry (business_date is
-- property-local). The guard above admits this one change; a cancelled invoice always has that entry (BR-MNY-04).
UPDATE receivables.invoice i SET cancelled_on = l.business_date
  FROM receivables.ledger_entry l
 WHERE i.status = 'cancelled' AND i.cancelled_on IS NULL
   AND l.ref_id = i.id AND l.entry_type = 'invoice_cancelled';

-- No CHECK ties cancelled_on to cancelled_at (C1, fix 3): cancelled_on stays nullable. The cancellation use case always sets
-- it from the property-local date of the cancellation; a row cancelled outside that path keeps the CANCELLED mark (from
-- cancelled_at) with no date shown.
