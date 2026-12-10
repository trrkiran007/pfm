-- 0102_receivables_booking_refund: OQ-210 / BR-BKG-05 / BR-BIL-08 / BR-MNY-03 / BR-MNY-04 (I6 slice 5, ADR-0015).
-- A refund on a booking is account credit, never a cancelled invoice (BR-BIL-08) or a credit note (BIL-16, R1): an advance lot of
-- origin `booking_refund` naming its booking invoice (`ref_type` invoice, `ref_id` the invoice), at most one per invoice, and its
-- ledger row of type `booking_refund` (advance up by the lot). The part the invoice still owes is applied to it at once through an
-- ordinary credit application. The `deposit_release` origin and `deposit_released` type belong to slice 8 and are not added here.
-- Runs as ps_migrator. Touches only the `receivables` schema. Forward only, additive (each check widens by one value).

ALTER TABLE receivables.advance_credit DROP CONSTRAINT advance_credit_origin_check;
ALTER TABLE receivables.advance_credit ADD CONSTRAINT advance_credit_origin_check
  CHECK (origin IN ('opening_advance', 'payment_overpayment', 'booking_refund'));

-- OQ-210: a booking refund lot names its booking invoice.
ALTER TABLE receivables.advance_credit ADD CONSTRAINT advance_credit_booking_refund_ref
  CHECK (origin <> 'booking_refund' OR ref_type = 'invoice');

-- OQ-210: one refund lot per booking invoice (a redelivered or second refund-due event cannot credit twice).
CREATE UNIQUE INDEX advance_credit_booking_refund_once ON receivables.advance_credit (tenant_id, ref_id)
  WHERE origin = 'booking_refund';

ALTER TABLE receivables.ledger_entry DROP CONSTRAINT ledger_entry_entry_type_check;
ALTER TABLE receivables.ledger_entry ADD CONSTRAINT ledger_entry_entry_type_check CHECK (entry_type IN (
  'opening_due', 'opening_advance', 'invoice_posted', 'invoice_cancelled', 'credit_applied', 'credit_reversed',
  'payment_received', 'payment_reversed', 'cheque_bounced', 'allocation_cleared', 'booking_refund'));
