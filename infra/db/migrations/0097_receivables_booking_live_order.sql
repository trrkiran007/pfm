-- 0097_receivables_booking_live_order: OQ-247 / BR-PAY-02 / ADR-0007 (I6 slice 4, slice 3 architect review M2). One online
-- order per booking: concurrent first orders of one booking each created a gateway order in slice 3; the payment rows now meet
-- this partial unique index, the loser's transaction is refused and the order command answers the kept payment (counted). The
-- captures posted for review as their own payments (OQ-142) share the booking reference and are excluded. A booking's order
-- fails only after its validity window (OQ-141), long after its hold expired, so no second order is ever needed.
-- Runs as ps_migrator. Touches only the `receivables` schema. Forward only, additive (an index).

CREATE UNIQUE INDEX payment_one_live_booking_order ON receivables.payment (tenant_id, booking_reference)
  WHERE purpose = 'booking' AND channel = 'online' AND capture_review IS NULL;
