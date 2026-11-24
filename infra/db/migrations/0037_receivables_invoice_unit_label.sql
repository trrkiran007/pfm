-- 0037_receivables_invoice_unit_label: the unit's label as it was at posting (BIL-07, BR-BIL-03, I4 slice 7). Runs as ps_migrator.
-- Touches only the receivables schema. The invoice PDF shows the unit from this snapshot, so a later rename of the unit
-- changes no invoice. The label is part of the posted substance: the guard refuses a change after posting (BR-MNY-03).
-- Invoices posted before this migration have no label (null) and their PDFs show no unit.

ALTER TABLE receivables.invoice ADD COLUMN unit_label text
  CHECK (unit_label IS NULL OR char_length(unit_label) BETWEEN 1 AND 60);

-- The guard of 0031 with the unit label added to the substance columns. Every other rule is unchanged.
CREATE OR REPLACE FUNCTION receivables.invoice_guard() RETURNS trigger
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
    OR NEW.unit_label IS DISTINCT FROM OLD.unit_label
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  ) THEN
    RAISE EXCEPTION 'receivables.invoice: a posted invoice is immutable; only settlement and cancellation change (BR-MNY-03)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
