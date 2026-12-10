-- 0100_bookings_payment_option_switch: owner ruling R14 / OQ-253 / BR-BKG-08 (I6 slice 4 fix pass F13).
-- The booking guard of 0092/0093 (merged, not edited; this file replaces the function as 0093 did) lets exactly one more change
-- through: a held booking's payment option between `online` and `account_credit`, while the booking stays held and no
-- `bookings.booking_payment` row exists for it (no payment or credit was decided). Every other column it fixes stays fixed, and
-- any other option change (offline, add to invoice, to or from null) is refused, for every role (a trigger, not a grant). The
-- application also checks the hold is live, the caller is the booker and Receivables reports no order and no reservation.
-- Runs as ps_migrator. Touches only the `bookings` schema. Forward only, backward compatible (the guard only widens by one case).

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
  RETURN NEW;
END
$$;
