-- 0088_receivables_payment_captured_method: the method of an online capture (PAY-09, coordinator default C1, 2026-11-29; I5 slice
-- 9 fix). Runs as ps_migrator. Touches only the receivables schema. Forward only; expand only (every existing row reads null).
--
-- An order whose payer bore a convenience fee was opened for one method (the checkout is restricted to it). The gateway's method
-- of the capture is recorded with it (a code such as `card` or `upi`, never instrument data), so a capture by another method is
-- shown for review (`method_mismatch`) while it posts as usual; the fee is never rewritten (0080's guard). Set once, by the
-- capture, and fixed after (BR-MNY-03).

ALTER TABLE receivables.payment
  ADD COLUMN captured_method text CHECK (captured_method IS NULL OR captured_method ~ '^[a-z_]{1,32}$'),
  -- Only an online payment carries one.
  ADD CONSTRAINT payment_captured_method_online CHECK (captured_method IS NULL OR channel = 'online');

CREATE FUNCTION receivables.payment_captured_method_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.captured_method IS NOT NULL AND NEW.captured_method IS DISTINCT FROM OLD.captured_method THEN
    RAISE EXCEPTION 'receivables.payment: the captured method of a payment is fixed once set (BR-MNY-03, PAY-09)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER payment_captured_method_guard BEFORE UPDATE ON receivables.payment
  FOR EACH ROW EXECUTE FUNCTION receivables.payment_captured_method_guard();

-- The capture writes it with the state (0054 grants only the machine's columns; this adds the one).
GRANT UPDATE (captured_method) ON receivables.payment TO ps_app;
