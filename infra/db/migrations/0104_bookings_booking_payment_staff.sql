-- 0104_bookings_booking_payment_staff: BKG-06 / OQ-214 / OQ-215 / OQ-216 (I6 slice 6). Staff book on behalf of a member and take
-- the payment offline or add the fee to the member's next invoice; each is decided like any arrival of money (ADR-0006 step 4)
-- and recorded in `booking_payment`:
--   * `offline`: the staff offline payment Receivables recorded (its payment id, unique per tenant as for an online payment, so
--     the recording request and the payment consumer decide it once between them);
--   * `add_to_invoice`: the charge Receivables keeps for the booking invoice; no payment and no reservation, so at most one
--     decision that placed it (confirmed or pending approval) per booking.
-- The plan's Schema table listed the offline payment shape (receivables) only; the decision table needs these two sources too.
-- Runs as ps_migrator. Touches only the `bookings` schema. Forward only, additive (a widened check, a replaced shape check that
-- admits every existing row, and a partial unique index).

ALTER TABLE bookings.booking_payment DROP CONSTRAINT booking_payment_source_check;
ALTER TABLE bookings.booking_payment ADD CONSTRAINT booking_payment_source_check
  CHECK (source IN ('online', 'account_credit', 'offline', 'add_to_invoice'));

-- OQ-213 / OQ-214 / OQ-215: a payment (online or offline) names its payment id, a credit decision its reservation, an
-- add-to-invoice decision neither.
ALTER TABLE bookings.booking_payment DROP CONSTRAINT booking_payment_source_shape;
ALTER TABLE bookings.booking_payment ADD CONSTRAINT booking_payment_source_shape CHECK (
  (source IN ('online', 'offline')) = (payment_id IS NOT NULL)
  AND (source = 'account_credit') = (reservation_id IS NOT NULL));

-- OQ-215: one add-to-invoice decision that placed the booking (an unplaced one does not count).
CREATE UNIQUE INDEX booking_payment_add_to_invoice_once ON bookings.booking_payment (tenant_id, booking_id)
  WHERE source = 'add_to_invoice' AND outcome <> 'unplaced';
