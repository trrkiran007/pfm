-- 0094_bookings_booking_payment: BR-BKG-03 / OQ-09 / OQ-213 / OQ-216 / OQ-217 (I6 slice 4, ADR-0006 step 4). One decision per
-- arrival of money for a booking: a verified online payment (its receivables payment id, unique per tenant) or account credit
-- reserved by pay from credit (its receivables reservation id, unique per tenant). The outcome is `confirmed`,
-- `pending_approval` or `unplaced` with the OQ-216 reason code (or `payment_reversed` when the reversal was seen first, so the
-- later success confirms nothing). Redelivery and reordering of the payment events change nothing: a payment already recorded
-- is never decided again. The payment, reservation and account are receivables ids (cross-context UUIDs, no foreign keys,
-- CLAUDE.md section 5). The plan placed this table in 0092; slice 3 left it to this slice. Plan migration numbers from 0094 shift
-- by one in commit order.
-- Runs as ps_migrator. Touches only the `bookings` schema. Forward only, additive. Append-only for ps_app (no UPDATE, no DELETE);
-- RLS enabled and forced, tenant policy plus the restrictive property policy (ADR-0004).

CREATE TABLE bookings.booking_payment (
  id              uuid        PRIMARY KEY,
  tenant_id       uuid        NOT NULL,
  property_id     uuid        NOT NULL,
  booking_id      uuid        NOT NULL,
  payment_id      uuid,
  reservation_id  uuid,
  account_id      uuid        NOT NULL,
  amount_minor    bigint      NOT NULL CHECK (amount_minor >= 0),
  source          text        NOT NULL CHECK (source IN ('online', 'account_credit')),
  outcome         text        NOT NULL CHECK (outcome IN ('confirmed', 'pending_approval', 'unplaced')),
  reason          text        CHECK (reason IS NULL OR reason IN (
                                'booking_not_found', 'booking_closed', 'slot_taken', 'capacity_full', 'start_passed',
                                'amount_mismatch', 'capture_review', 'already_paid', 'not_final', 'payment_reversed')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz CHECK (deleted_at IS NULL),
  version         integer     NOT NULL DEFAULT 1,
  -- OQ-213: an online decision names its payment, a credit decision its reservation, never both.
  CONSTRAINT booking_payment_source_shape CHECK (
    (source = 'online') = (payment_id IS NOT NULL) AND (source = 'account_credit') = (reservation_id IS NOT NULL)),
  -- OQ-216: an unplaced decision says why; a confirmation or a pending approval has no reason.
  CONSTRAINT booking_payment_reason_iff_unplaced CHECK ((outcome = 'unplaced') = (reason IS NOT NULL))
);

-- BR-PAY-02 / OQ-216: one decision per payment and per credit reservation.
CREATE UNIQUE INDEX booking_payment_payment_once ON bookings.booking_payment (tenant_id, payment_id)
  WHERE payment_id IS NOT NULL;
CREATE UNIQUE INDEX booking_payment_reservation_once ON bookings.booking_payment (tenant_id, reservation_id)
  WHERE reservation_id IS NOT NULL;
CREATE INDEX booking_payment_booking_idx ON bookings.booking_payment (tenant_id, property_id, booking_id);

ALTER TABLE bookings.booking_payment ENABLE ROW LEVEL SECURITY;
ALTER TABLE bookings.booking_payment FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bookings.booking_payment
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON bookings.booking_payment AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- BR-MNY-03: a decision is never edited or deleted by the runtime role; the scheduler role and reporting have no access.
REVOKE UPDATE, DELETE, TRUNCATE ON bookings.booking_payment FROM ps_app;
REVOKE ALL ON bookings.booking_payment FROM ps_system;
REVOKE ALL ON bookings.booking_payment FROM ps_readonly;

COMMENT ON TABLE bookings.booking_payment IS
  'I6 slice 4 (OQ-216): one decision per booking payment or credit reservation; append-only';
