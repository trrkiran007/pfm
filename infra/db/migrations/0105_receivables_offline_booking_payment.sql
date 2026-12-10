-- 0105_receivables_offline_booking_payment: BKG-06 / OQ-214 / BR-PAY-02 (I6 slice 6). Staff may take a booking's payment offline
-- (cash, bank transfer, UPI, demand draft): the offline payment names the booking it pays, as an online booking order does
-- (`purpose = booking` with its `booking_reference`, a cross-context UUID, no foreign key), pays no invoice and is reserved for the
-- booking until Bookings decides (OQ-212). 0066 forbade both columns on offline payments; this replaces only that part of its shape
-- check: every other offline payment keeps neither, and an offline payment still carries none of the gateway, order, opener or
-- review columns. One offline payment per booking (the race guard of the idempotent recording command). The 0066 guard already
-- fixes purpose and booking reference once written (BR-MNY-03).
-- Runs as ps_migrator. Touches only the `receivables` schema. Forward only, additive (a replaced check that admits every existing
-- row, and a partial unique index).

ALTER TABLE receivables.payment DROP CONSTRAINT payment_online_gateway_shape;
ALTER TABLE receivables.payment ADD CONSTRAINT payment_online_gateway_shape CHECK (
  (channel = 'online' AND gateway_credential_id IS NOT NULL AND gateway_order_id IS NOT NULL)
  OR (channel = 'offline' AND gateway_credential_id IS NULL AND gateway_order_id IS NULL AND gateway_payment_id IS NULL
      AND order_invoice_ids IS NULL AND opened_by IS NULL AND capture_review IS NULL
      AND ((purpose IS NULL AND booking_reference IS NULL)
           OR (purpose IS NOT DISTINCT FROM 'booking' AND booking_reference IS NOT NULL))));

-- 0066's `payment_booking_reference_purpose` (booking_reference IS NULL OR purpose = 'booking') passes when purpose is NULL (a
-- CHECK accepts NULL), so a reference without a purpose was admitted on any channel; this one is NULL-safe. Every existing row
-- satisfies it (a booking order always names its purpose).
ALTER TABLE receivables.payment ADD CONSTRAINT payment_booking_reference_names_booking
  CHECK (booking_reference IS NULL OR purpose IS NOT DISTINCT FROM 'booking');

-- BR-PAY-02 / OQ-214: one offline payment per booking.
CREATE UNIQUE INDEX payment_one_offline_booking_payment ON receivables.payment (tenant_id, booking_reference)
  WHERE purpose = 'booking' AND channel = 'offline';
