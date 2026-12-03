-- 0110_receivables_deposit_released_held: OQ-271 / R23 / OQ-294 (proposed) / BR-MNY-04 (I6 slice 8). 0109 widened the ledger
-- entry-type check with `deposit_released`; every database ledger type must be documented in StatementLine.entryType (the OQ-271
-- contract test), and documenting a new value needs owner-approved oasdiff ignore lines (as OQ-117 and OQ-275 did), which this
-- slice may not add. Until the owner rules (OQ-294), the check returns to its 0102 values: the ledger refuses `deposit_released`
-- again, so no deposit release is credited (the Receivables consumer is not wired). 0109 is not edited; its `deposit_release` lot
-- origin and its guard trigger (which fires only for that type) stay. No row of the type exists anywhere: 0109 never shipped.
-- Runs as ps_migrator. Touches only the `receivables` schema. Forward only.

ALTER TABLE receivables.ledger_entry DROP CONSTRAINT ledger_entry_entry_type_check;
ALTER TABLE receivables.ledger_entry ADD CONSTRAINT ledger_entry_entry_type_check CHECK (entry_type IN (
  'opening_due', 'opening_advance', 'invoice_posted', 'invoice_cancelled', 'credit_applied', 'credit_reversed',
  'payment_received', 'payment_reversed', 'cheque_bounced', 'allocation_cleared', 'booking_refund'));
