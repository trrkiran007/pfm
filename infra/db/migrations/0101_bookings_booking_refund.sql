-- 0101_bookings_booking_refund: BR-BKG-05 / OQ-209 / OQ-222 / BR-MNY-03 (I6 slice 5).
-- The refund a cancellation or rejection of a paid booking recorded, split into its fee, tax and deposit parts (the tier percent
-- of the fee and of its tax, each rounded half-up, and the deposit; 100% for a property cancellation, a closure, a rejection, a
-- booking never confirmed and a pending booking undecided at its start). The parts exist all or none, are never negative, sum to
-- `refund_minor`, and only on a cancelled or rejected booking. Once recorded, the refund (total and parts) never changes, for
-- every role: the booking guard of 0092/0093/0100 is replaced (those files are not edited) with one more clause. Free bookings
-- keep the I3 refund column alone (no split). The plan's deposit table moves to the next free number.
-- Runs as ps_migrator. Touches only the `bookings` schema. Forward only, additive, backward compatible (new nullable columns).

ALTER TABLE bookings.booking
  ADD COLUMN refund_fee_minor     bigint CHECK (refund_fee_minor IS NULL OR refund_fee_minor >= 0),
  ADD COLUMN refund_tax_minor     bigint CHECK (refund_tax_minor IS NULL OR refund_tax_minor >= 0),
  ADD COLUMN refund_deposit_minor bigint CHECK (refund_deposit_minor IS NULL OR refund_deposit_minor >= 0);

ALTER TABLE bookings.booking ADD CONSTRAINT booking_refund_split_shape CHECK (
  (refund_fee_minor IS NULL AND refund_tax_minor IS NULL AND refund_deposit_minor IS NULL)
  OR (refund_fee_minor IS NOT NULL AND refund_tax_minor IS NOT NULL AND refund_deposit_minor IS NOT NULL
      AND refund_fee_minor + refund_tax_minor + refund_deposit_minor = refund_minor
      AND status IN ('cancelled', 'rejected')));

CREATE OR REPLACE FUNCTION bookings.booking_charge_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.payment_option IS DISTINCT FROM OLD.payment_option
    AND NOT (
      OLD.status = 'held' AND NEW.status = 'held'
      AND OLD.payment_option IN ('online', 'account_credit')
      AND NEW.payment_option IN ('online', 'account_credit')
      AND NOT EXISTS (SELECT 1 FROM bookings.booking_payment p
                       WHERE p.tenant_id = OLD.tenant_id AND p.booking_id = OLD.id)
    )
  THEN
    RAISE EXCEPTION 'bookings.booking: the payment option changes only between online and account_credit while held and unpaid (R14, OQ-253)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.fee_minor IS DISTINCT FROM OLD.fee_minor
    OR NEW.tax_minor IS DISTINCT FROM OLD.tax_minor
    OR NEW.deposit_minor IS DISTINCT FROM OLD.deposit_minor
    OR NEW.currency IS DISTINCT FROM OLD.currency
    OR NEW.round_off_minor IS DISTINCT FROM OLD.round_off_minor
    OR NEW.total_minor IS DISTINCT FROM OLD.total_minor
    OR NEW.charge_head_id IS DISTINCT FROM OLD.charge_head_id
    OR NEW.tax_rate_bp IS DISTINCT FROM OLD.tax_rate_bp
    OR NEW.hsn_sac IS DISTINCT FROM OLD.hsn_sac
    OR NEW.line_description IS DISTINCT FROM OLD.line_description
    OR NEW.round_off_enabled IS DISTINCT FROM OLD.round_off_enabled
    OR NEW.collecting_entity_id IS DISTINCT FROM OLD.collecting_entity_id
    OR NEW.priced_on IS DISTINCT FROM OLD.priced_on
    OR NEW.terms_snapshot IS DISTINCT FROM OLD.terms_snapshot
    OR NEW.unit_id IS DISTINCT FROM OLD.unit_id
    OR NEW.member_id IS DISTINCT FROM OLD.member_id
    OR NEW.amenity_id IS DISTINCT FROM OLD.amenity_id
    OR NEW.created_by_kind IS DISTINCT FROM OLD.created_by_kind
    OR NEW.hold_expires_at IS DISTINCT FROM OLD.hold_expires_at
  THEN
    RAISE EXCEPTION 'bookings.booking: the money, charge snapshot, terms and parties of a booking are fixed when it is written (BR-BKG-08, OQ-229)'
      USING ERRCODE = 'check_violation';
  END IF;
  -- I6 slice 5 (BR-BKG-05, BR-MNY-03): a recorded refund split, and the refund total beside it, are append-only facts.
  IF OLD.refund_fee_minor IS NOT NULL
    AND (NEW.refund_fee_minor IS DISTINCT FROM OLD.refund_fee_minor
      OR NEW.refund_tax_minor IS DISTINCT FROM OLD.refund_tax_minor
      OR NEW.refund_deposit_minor IS DISTINCT FROM OLD.refund_deposit_minor
      OR NEW.refund_minor IS DISTINCT FROM OLD.refund_minor)
  THEN
    RAISE EXCEPTION 'bookings.booking: a recorded refund is never changed (BR-BKG-05, BR-MNY-03)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

-- OQ-222: the pending-at-start sweep finds paid bookings still pending approval by their start.
CREATE INDEX booking_pending_paid_start_idx ON bookings.booking (tenant_id, starts_at)
  WHERE status = 'pending_approval' AND payment_option IS NOT NULL;
