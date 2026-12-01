-- 0093_bookings_paid_booking_guard: BKG-04 / BR-BKG-08 / BR-MNY-02 / BR-MNY-03 / OQ-229 / owner ruling R16 (I6 slice 3 fix
-- pass F7). 0092 is merged and is not edited; this file extends it.
-- 1. The booking guard of 0092 also fixes, after insert, who and what a booking is (amenity, unit, member, who created it), the
--    terms the booker accepted (terms_snapshot) and the hold expiry, for every role (a trigger, not a grant). Status, refund,
--    decision and cancellation columns still write.
-- 2. Checks on the charge snapshot (added NOT VALID, then validated): a round-off is half-up to the whole rupee, so -49 to +50
--    paise; with round-off off it is 0, with round-off on the total is a whole rupee; a paid fee carries its charge head and
--    line description; a payment option needs a total of at least one paisa (R16); a booking without a payment option carries
--    none of the snapshot columns (the I3 free-row values only: round-off 0, the rest null).
-- Runs as ps_migrator. Touches only the `bookings` schema. Forward only, additive. RLS on bookings.booking is unchanged.

CREATE OR REPLACE FUNCTION bookings.booking_charge_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.fee_minor IS DISTINCT FROM OLD.fee_minor
    OR NEW.tax_minor IS DISTINCT FROM OLD.tax_minor
    OR NEW.deposit_minor IS DISTINCT FROM OLD.deposit_minor
    OR NEW.currency IS DISTINCT FROM OLD.currency
    OR NEW.round_off_minor IS DISTINCT FROM OLD.round_off_minor
    OR NEW.total_minor IS DISTINCT FROM OLD.total_minor
    OR NEW.payment_option IS DISTINCT FROM OLD.payment_option
    OR NEW.charge_head_id IS DISTINCT FROM OLD.charge_head_id
    OR NEW.tax_rate_bp IS DISTINCT FROM OLD.tax_rate_bp
    OR NEW.hsn_sac IS DISTINCT FROM OLD.hsn_sac
    OR NEW.line_description IS DISTINCT FROM OLD.line_description
    OR NEW.round_off_enabled IS DISTINCT FROM OLD.round_off_enabled
    OR NEW.collecting_entity_id IS DISTINCT FROM OLD.collecting_entity_id
    OR NEW.priced_on IS DISTINCT FROM OLD.priced_on
    -- 0093 (F7): who and what the booking is, the accepted terms and the hold expiry.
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
  RETURN NEW;
END
$$;

-- BR-MNY-02: round-off is half-up to the whole rupee: x.50 rounds up (+50), x.49 down (-49).
ALTER TABLE bookings.booking ADD CONSTRAINT booking_round_off_whole_rupee
  CHECK (round_off_minor BETWEEN -49 AND 50) NOT VALID;
-- BR-MNY-02: with round-off off there is none; with it on the total is a whole rupee.
ALTER TABLE bookings.booking ADD CONSTRAINT booking_round_off_off_is_zero
  CHECK (round_off_enabled IS DISTINCT FROM false OR round_off_minor = 0) NOT VALID;
ALTER TABLE bookings.booking ADD CONSTRAINT booking_round_off_on_whole_total
  CHECK (round_off_enabled IS DISTINCT FROM true OR total_minor % 100 = 0) NOT VALID;
-- OQ-229: the fee line of a paid booking posts under its charge head with its description.
ALTER TABLE bookings.booking ADD CONSTRAINT booking_fee_line_snapshot
  CHECK (payment_option IS NULL OR fee_minor = 0 OR (charge_head_id IS NOT NULL AND line_description IS NOT NULL)) NOT VALID;
-- R16: a paid booking always has something to pay.
ALTER TABLE bookings.booking ADD CONSTRAINT booking_paid_total_positive
  CHECK (payment_option IS NULL OR total_minor >= 1) NOT VALID;
-- OQ-229: a booking without a payment option (free, or written before I6) has no charge snapshot.
ALTER TABLE bookings.booking ADD CONSTRAINT booking_free_no_snapshot
  CHECK (payment_option IS NOT NULL OR (charge_head_id IS NULL AND tax_rate_bp IS NULL AND hsn_sac IS NULL
                                        AND line_description IS NULL AND round_off_enabled IS NULL
                                        AND collecting_entity_id IS NULL AND priced_on IS NULL AND round_off_minor = 0))
  NOT VALID;

ALTER TABLE bookings.booking VALIDATE CONSTRAINT booking_round_off_whole_rupee;
ALTER TABLE bookings.booking VALIDATE CONSTRAINT booking_round_off_off_is_zero;
ALTER TABLE bookings.booking VALIDATE CONSTRAINT booking_round_off_on_whole_total;
ALTER TABLE bookings.booking VALIDATE CONSTRAINT booking_fee_line_snapshot;
ALTER TABLE bookings.booking VALIDATE CONSTRAINT booking_paid_total_positive;
ALTER TABLE bookings.booking VALIDATE CONSTRAINT booking_free_no_snapshot;
