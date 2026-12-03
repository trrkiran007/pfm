-- 0111_receivables_deposit_released_admitted: BKG-12 / OQ-294 (owner ruling R32) / OQ-271 / OQ-121 / BR-MNY-04 (I6 slice 8). The
-- owner documented `deposit_released` in StatementLine.entryType (R32), so the ledger entry-type check admits it again (0110 held
-- it back). The 0109 trigger still requires each `deposit_released` row to name a `deposit_release` lot of its own account and
-- tenant with that lot's amount (no credit from nothing). 0109 and 0110 are not edited.
-- Runs as ps_migrator. Touches only the `receivables` schema. Forward only, additive (the check widens by one value).

ALTER TABLE receivables.ledger_entry DROP CONSTRAINT ledger_entry_entry_type_check;
ALTER TABLE receivables.ledger_entry ADD CONSTRAINT ledger_entry_entry_type_check CHECK (entry_type IN (
  'opening_due', 'opening_advance', 'invoice_posted', 'invoice_cancelled', 'credit_applied', 'credit_reversed',
  'payment_received', 'payment_reversed', 'cheque_bounced', 'allocation_cleared', 'booking_refund', 'deposit_released'));
