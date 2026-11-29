-- 0080_receivables_convenience_fee: the convenience fee of online payments (PAY-09, OQ-08, BR-MNY-01, BR-MNY-03, Q-12; I5 slice 9,
-- P1 behind pay.convenience_fee). Runs as ps_migrator. Touches only the receivables schema. Forward only; expand only: every
-- existing row reads as "no fee" (every method absorbed, zero on every payment), so nothing changes until a property changes a
-- rule while the flag is on.
--
-- The rules per online method live on the property's billing row as one JSON object (method -> bearer, fixed paise as a decimal
-- string, basis points), so they share the version of the payment and billing settings (OQ-110). The application validates each
-- rule; the check here keeps the column an object. A payment records the fee the payer bore and the method it was computed for:
-- OQ-08, the order amount at the gateway is amount_minor plus the fee, the fee its own line, never allocated, never advance.
-- No tax column: OQ-08 leaves the fee's tax treatment open (stopped and reported in slice 9).

ALTER TABLE receivables.property_billing
  ADD COLUMN convenience_fees jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(convenience_fees) = 'object');

ALTER TABLE receivables.payment
  ADD COLUMN convenience_fee_minor  bigint NOT NULL DEFAULT 0
    CHECK (convenience_fee_minor >= 0 AND convenience_fee_minor <= 9007199254740991),
  ADD COLUMN convenience_fee_method text
    CHECK (convenience_fee_method IS NULL OR convenience_fee_method IN ('upi', 'card', 'netbanking', 'wallet')),
  -- A fee is only ever borne on an online order, and always names its method; an offline payment never carries one.
  ADD CONSTRAINT payment_convenience_fee_online CHECK (
    (convenience_fee_minor = 0 AND convenience_fee_method IS NULL)
    OR (convenience_fee_minor > 0 AND channel = 'online' AND convenience_fee_method IS NOT NULL)),
  -- BR-MNY-01: the order amount (amount plus fee) stays within 2^53-1 paise.
  ADD CONSTRAINT payment_convenience_fee_order_range CHECK (amount_minor + convenience_fee_minor <= 9007199254740991);

-- BR-MNY-03: the fee is fixed when the order is written. Refused for every role (check_violation); ps_app has no column grant on
-- it either (0054 grants only the machine's columns).
CREATE FUNCTION receivables.payment_convenience_fee_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.convenience_fee_minor IS DISTINCT FROM OLD.convenience_fee_minor
    OR NEW.convenience_fee_method IS DISTINCT FROM OLD.convenience_fee_method
  THEN
    RAISE EXCEPTION 'receivables.payment: the convenience fee of a payment is fixed (BR-MNY-03, PAY-09)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER payment_convenience_fee_guard BEFORE UPDATE ON receivables.payment
  FOR EACH ROW EXECUTE FUNCTION receivables.payment_convenience_fee_guard();

-- The daily summary's fee line reads the fees of the day's captures (PAY-10 with PAY-09).
CREATE INDEX payment_convenience_fee_idx ON receivables.payment (tenant_id, property_id, posted_at)
  WHERE convenience_fee_minor > 0;
