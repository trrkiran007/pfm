-- 0092_bookings_paid_booking: BKG-04 / AMN-04 / OQ-208 / OQ-229 / OQ-235 (I6 slice 3). A paid booking records how it is paid
-- (`payment_option`: `online`, `offline`, `account_credit`, `add_to_invoice`; null for a free booking) and the charge snapshot
-- Receivables priced for it before the hold: the charge head, its tax rate, HSN/SAC and line description, the round-off
-- setting and amount, the total and the collecting entity (cross-context UUIDs, no foreign keys, CLAUDE.md section 5), and the
-- property-local day it was priced on (`priced_on`, owner ruling R10). The booking invoice posts from this snapshot (slice 4),
-- so the rate is fixed at hold (OQ-229). The defaulter override reason (slice 7) and the payment reversal flag (slice 4,
-- OQ-217) are the other columns of the plan's 0092 row. `booking_payment` (one row per payment id, slice 4) is not created
-- here: no slice 3 code writes it.
-- Guards (BR-BKG-08, BR-MNY-03): the money and snapshot columns never change after insert, for every role (a trigger, not a
-- grant); a payment option needs its entity, total, rate, round-off setting and priced day; total = fee + tax + deposit +
-- round-off; a round-off is to the whole rupee, at most 50 paise either way (BR-MNY-02).
-- Runs as ps_migrator. Touches only the `bookings` schema. Forward only, additive: rows written before it keep a null option,
-- snapshot and total and a round-off of 0. RLS on bookings.booking is unchanged (enabled and forced since 0022).

ALTER TABLE bookings.booking
  ADD COLUMN payment_option            text
    CHECK (payment_option IS NULL OR payment_option IN ('online', 'offline', 'account_credit', 'add_to_invoice')),
  ADD COLUMN charge_head_id            uuid,
  ADD COLUMN tax_rate_bp               integer CHECK (tax_rate_bp IS NULL OR tax_rate_bp BETWEEN 0 AND 10000),
  ADD COLUMN hsn_sac                   text CHECK (hsn_sac IS NULL OR hsn_sac ~ '^[0-9]{2,8}$'),
  ADD COLUMN line_description          text
    CHECK (line_description IS NULL OR char_length(line_description) BETWEEN 1 AND 200),
  ADD COLUMN round_off_enabled         boolean,
  ADD COLUMN collecting_entity_id      uuid,
  ADD COLUMN round_off_minor           bigint NOT NULL DEFAULT 0 CHECK (round_off_minor BETWEEN -50 AND 50),
  ADD COLUMN total_minor               bigint CHECK (total_minor IS NULL OR total_minor >= 0),
  ADD COLUMN priced_on                 date,
  ADD COLUMN defaulter_override_reason text
    CHECK (defaulter_override_reason IS NULL OR char_length(defaulter_override_reason) BETWEEN 1 AND 300),
  ADD COLUMN payment_reversed_at       timestamptz;

-- BR-MNY-02: the total is the sum of its lines plus the round-off (a row written before 0092 has no total).
ALTER TABLE bookings.booking ADD CONSTRAINT booking_total_is_sum
  CHECK (total_minor IS NULL OR total_minor = fee_minor + tax_minor + deposit_minor + round_off_minor);

-- OQ-229 / OQ-235: a paid booking carries its whole snapshot; the entity it was priced under is never missing.
ALTER TABLE bookings.booking ADD CONSTRAINT booking_payment_snapshot
  CHECK (payment_option IS NULL OR (collecting_entity_id IS NOT NULL AND total_minor IS NOT NULL AND priced_on IS NOT NULL
                                    AND tax_rate_bp IS NOT NULL AND round_off_enabled IS NOT NULL));

COMMENT ON COLUMN bookings.booking.payment_option IS
  'I6 (BKG-04, OQ-213, OQ-214, OQ-215): online, offline, account_credit or add_to_invoice; null for a free booking';
COMMENT ON COLUMN bookings.booking.collecting_entity_id IS
  'OQ-229 / OQ-235: receivables collecting entity the charge was priced under (cross-context UUID, no foreign key)';
COMMENT ON COLUMN bookings.booking.priced_on IS
  'OQ-230 / OQ-235: property-local day the charge was priced on; the order is refused (409) when the entity in force differs';

-- BR-BKG-08 / BR-MNY-03 / OQ-229: the money and the charge snapshot of a booking are fixed when it is written.
CREATE FUNCTION bookings.booking_charge_guard() RETURNS trigger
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
  THEN
    RAISE EXCEPTION 'bookings.booking: the money and charge snapshot of a booking are fixed when it is written (BR-BKG-08, OQ-229)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER booking_charge_guard BEFORE UPDATE ON bookings.booking
  FOR EACH ROW EXECUTE FUNCTION bookings.booking_charge_guard();
