-- 0109_receivables_deposit_release: BKG-12 / OQ-220 / OQ-225 (owner ruling R13) / OQ-210 / BR-MNY-03 / BR-MNY-04 (I6 slice 8,
-- ADR-0015). A released deposit is account credit given back for the booking: an advance lot of origin `deposit_release` naming its
-- booking invoice (`ref_type` invoice, `ref_id` the invoice), at most one per invoice, and its ledger row of type
-- `deposit_released` (advance up by the lot). The part the invoice still owes is applied at once through an ordinary credit
-- application (R13: free credit never exceeds the deposit received). A `deposit_released` ledger row must name an existing
-- `deposit_release` lot of its own account and tenant (a trigger: no credit from nothing).
-- Runs as ps_migrator. Touches only the `receivables` schema. Forward only, additive (each check widens by one value).

ALTER TABLE receivables.advance_credit DROP CONSTRAINT advance_credit_origin_check;
ALTER TABLE receivables.advance_credit ADD CONSTRAINT advance_credit_origin_check
  CHECK (origin IN ('opening_advance', 'payment_overpayment', 'booking_refund', 'deposit_release'));

-- OQ-225: a deposit release lot names its booking invoice.
ALTER TABLE receivables.advance_credit ADD CONSTRAINT advance_credit_deposit_release_ref
  CHECK (origin <> 'deposit_release' OR ref_type = 'invoice');

-- OQ-220: one deposit release lot per booking invoice (a redelivered or second release event cannot credit twice).
CREATE UNIQUE INDEX advance_credit_deposit_release_once ON receivables.advance_credit (tenant_id, ref_id)
  WHERE origin = 'deposit_release';

ALTER TABLE receivables.ledger_entry DROP CONSTRAINT ledger_entry_entry_type_check;
ALTER TABLE receivables.ledger_entry ADD CONSTRAINT ledger_entry_entry_type_check CHECK (entry_type IN (
  'opening_due', 'opening_advance', 'invoice_posted', 'invoice_cancelled', 'credit_applied', 'credit_reversed',
  'payment_received', 'payment_reversed', 'cheque_bounced', 'allocation_cleared', 'booking_refund', 'deposit_released'));

-- BR-MNY-04: a deposit_released row is the lot it names, on its own account (no credit from nothing).
CREATE FUNCTION receivables.deposit_released_names_lot() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.ref_type <> 'advance_credit' OR NOT EXISTS (
    SELECT 1 FROM receivables.advance_credit c
     WHERE c.id = NEW.ref_id AND c.tenant_id = NEW.tenant_id AND c.account_id = NEW.account_id
       AND c.origin = 'deposit_release' AND c.original_minor = NEW.advance_delta)
  THEN
    RAISE EXCEPTION 'receivables.ledger_entry: a deposit_released row names its deposit_release lot (BKG-12, BR-MNY-04)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER ledger_entry_deposit_released_lot BEFORE INSERT ON receivables.ledger_entry
  FOR EACH ROW WHEN (NEW.entry_type = 'deposit_released')
  EXECUTE FUNCTION receivables.deposit_released_names_lot();
