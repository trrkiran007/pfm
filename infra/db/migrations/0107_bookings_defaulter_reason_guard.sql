-- 0107_bookings_defaulter_reason_guard: BR-BKG-06 / OQ-219 / BR-MNY-03 (I6 slice 7 fix pass F8). 0092 added the staff override
-- reason (bookings.booking.defaulter_override_reason) and 0093 to 0103 extended the booking guard; those files are merged and are
-- not edited. This file extends the guard once more (CREATE OR REPLACE, the body of 0103 plus one check): the override reason is
-- written with the booking and is never changed, cleared or added afterwards, for every role (a trigger, not a grant).
-- Runs as ps_migrator. Touches only the `bookings` schema. Forward only, additive. RLS on bookings.booking is unchanged.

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
  -- I6 slice 5 (BR-BKG-05, BR-MNY-03): a recorded refund split, the round-off a full-basis refund returned (0103, OQ-268) and
  -- the refund total beside them are append-only facts.
  IF OLD.refund_fee_minor IS NOT NULL
    AND (NEW.refund_fee_minor IS DISTINCT FROM OLD.refund_fee_minor
      OR NEW.refund_tax_minor IS DISTINCT FROM OLD.refund_tax_minor
      OR NEW.refund_deposit_minor IS DISTINCT FROM OLD.refund_deposit_minor
      OR NEW.refund_round_off_minor IS DISTINCT FROM OLD.refund_round_off_minor
      OR NEW.refund_minor IS DISTINCT FROM OLD.refund_minor)
  THEN
    RAISE EXCEPTION 'bookings.booking: a recorded refund is never changed (BR-BKG-05, BR-MNY-03)'
      USING ERRCODE = 'check_violation';
  END IF;
  -- 0107 (F8, OQ-219): the staff override reason is a fact of the creation, never changed, cleared or added afterwards.
  IF NEW.defaulter_override_reason IS DISTINCT FROM OLD.defaulter_override_reason THEN
    RAISE EXCEPTION 'bookings.booking: the defaulter override reason is fixed when the booking is written (BR-BKG-06, OQ-219)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
